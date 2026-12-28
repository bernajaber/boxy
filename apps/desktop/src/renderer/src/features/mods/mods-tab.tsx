import {
  MOD_BUNDLE_EXTENSION,
  MOD_BUNDLE_MAX_BYTES,
  type ModImportPreview,
  type ModView,
  type ModWorkspaceOption,
} from '@n8n-werk/protocol/host-api/mods';
import {
  AlertCircleIcon,
  DownloadIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  MoreHorizontalIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SparklesIcon,
  UploadIcon,
  XIcon,
} from 'lucide-react';
import {useEffect, useMemo, useRef, useState} from 'react';

import {
  ItemDetail,
  ItemIcon,
  ItemMain,
  ItemName,
  ItemRow,
  ItemText,
} from '@/components/item-row';
import {
  SettingsCard,
  SettingsCount,
  SettingsHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {Alert, AlertDescription} from '@/components/ui/alert';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {Input} from '@/components/ui/input';
import {Label} from '@/components/ui/label';
import {Switch} from '@/components/ui/switch';
import {Tabs, TabsContent, TabsList, TabsTrigger} from '@/components/ui/tabs';
import {Textarea} from '@/components/ui/textarea';
import {cn} from '@/lib/utils';

import {
  ExportModsDialog,
  ImportModsDialog,
  ModDropOverlay,
} from './mod-share-dialogs';
import {
  computeModSlotOccupancy,
  MOD_SLOT_BY_ID,
  MOD_SLOT_CATEGORIES,
  MOD_SLOT_ENTRIES,
  type ModMapSurfaceId,
  type ModSlotEntry,
  type ModSlotFilter,
} from './mod-slot-catalog';
import {ModSlotMap} from './mod-slot-map';
import {modIcon, useModUiContext} from './use-mod-ui';
import type {ModsState} from './use-mods';

const STARTER_IDEAS = [
  {
    title: 'Telegram bridge',
    prompt:
      'Send me a Telegram message whenever a task finishes, and let me reply from there.',
  },
  {
    title: 'Long-task chime',
    prompt:
      'Play a gentle notification sound whenever a task takes longer than 30 seconds.',
  },
  {
    title: 'End-of-day Slack digest',
    prompt:
      'Post a short summary of completed threads to my Slack DM at 6 pm each weekday.',
  },
  {
    title: 'Auto-label PRs',
    prompt:
      'When a thread opens a GitHub PR, tag it based on which packages were touched.',
  },
];

/** The row's one line under the name: what the mod does, or what it needs from the user. */
function rowDetail(
  mod: ModView,
  workspaces: readonly ModWorkspaceOption[],
): string {
  if (mod.status === 'error') return 'Not working';

  if (mod.status === 'needs-review')
    return `Shared in ${mod.workspaceName ?? 'this workspace'}. Review it to turn it on.`;

  if (mod.enabled && mod.enabledWorkspaces !== undefined) {
    const liveIds = new Set(workspaces.map(w => w.id));
    const activeIds =
      workspaces.length > 0
        ? mod.enabledWorkspaces.filter(id => liveIds.has(id))
        : mod.enabledWorkspaces;

    if (activeIds.length === 0) return `No workspaces · ${mod.description}`;

    if (activeIds.length === 1) {
      const wsName =
        workspaces.find(w => w.id === activeIds[0])?.name ?? '1 workspace';

      return `Only in ${wsName} · ${mod.description}`;
    }

    return `${activeIds.length} workspaces · ${mod.description}`;
  }

  return mod.description;
}

function ModSlotsCatalogList({
  slotCategory,
  onSelectCategory,
  groupedSlots,
  selectedSlotId,
  onHoverSlot,
  onToggleSlot,
  onAddMod,
  onResetFilters,
}: {
  slotCategory: ModSlotFilter;
  onSelectCategory: (cat: ModSlotFilter) => void;
  groupedSlots: Array<{
    id: string;
    label: string;
    items: readonly ModSlotEntry[];
  }>;
  selectedSlotId: string | null;
  onHoverSlot: (id: string | null) => void;
  onToggleSlot: (id: string) => void;
  onAddMod: (slot: ModSlotEntry) => void;
  onResetFilters: () => void;
}) {
  return (
    <>
      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        {[{id: 'all' as const, label: 'All'}, ...MOD_SLOT_CATEGORIES].map(
          cat => {
            const selected = slotCategory === cat.id;

            return (
              <button
                key={cat.id}
                type="button"
                aria-pressed={selected}
                onClick={() => onSelectCategory(cat.id)}
                className={cn(
                  'inline-flex cursor-pointer items-center rounded-full border px-2.5 py-0.5 type-caption transition-colors duration-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring',
                  selected
                    ? 'border-hairline bg-surface font-medium text-ink'
                    : 'border-transparent text-muted-ink hover:bg-floor-hover hover:text-ink',
                )}
              >
                {cat.label}
              </button>
            );
          },
        )}
      </div>

      {groupedSlots.length === 0 ? (
        <div className="mt-6 flex flex-col items-center justify-center gap-2.5 rounded-(--radius-card) border border-hairline bg-surface/30 px-6 py-10 text-center">
          <p className="m-0 type-small text-muted-ink">
            No mod capabilities match your current filter.
          </p>
          <Button variant="outline" size="sm" onClick={onResetFilters}>
            Reset filters
          </Button>
        </div>
      ) : (
        groupedSlots.map((group, idx) => (
          <SettingsSection
            key={group.id}
            className={idx === 0 ? 'border-t-0' : undefined}
            title={
              <>
                {group.label}{' '}
                <SettingsCount>{group.items.length}</SettingsCount>
              </>
            }
          >
            <SettingsCard>
              {group.items.map(slot => {
                const isSelected = selectedSlotId === slot.id;

                return (
                  <div
                    key={slot.id}
                    onMouseEnter={() => onHoverSlot(slot.id)}
                    onMouseLeave={() => onHoverSlot(null)}
                    className={cn(
                      'group/row -mx-5 flex items-center justify-between gap-4 border-t border-hairline-soft px-5 py-3 transition-colors duration-100 first:border-t-0 first:rounded-t-(--radius-card) last:rounded-b-(--radius-card) max-md:-mx-3.5 max-md:px-3.5',
                      isSelected ? 'bg-selected' : 'hover:bg-floor-hover',
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => onToggleSlot(slot.id)}
                      className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                    >
                      <span className="type-small font-medium text-ink">
                        {slot.label}
                      </span>
                      <span className="type-caption text-muted-ink">
                        {slot.description}
                      </span>
                    </button>

                    <div className="grid shrink-0 items-center justify-items-end">
                      <span
                        className={cn(
                          'col-start-1 row-start-1 whitespace-nowrap type-caption text-muted-soft transition-opacity duration-100 group-hover/row:pointer-events-none group-hover/row:opacity-0 [@media(hover:none)]:pointer-events-none [@media(hover:none)]:opacity-0',
                          isSelected && 'pointer-events-none opacity-0',
                        )}
                      >
                        {slot.locationHint}
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => onAddMod(slot)}
                        className={cn(
                          'col-start-1 row-start-1 whitespace-nowrap transition-opacity duration-100 focus-visible:opacity-100',
                          isSelected
                            ? 'opacity-100'
                            : 'pointer-events-none opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100',
                        )}
                      >
                        <PlusIcon className="size-3.5" />
                        Add mod
                      </Button>
                    </div>
                  </div>
                );
              })}
            </SettingsCard>
          </SettingsSection>
        ))
      )}
    </>
  );
}

export function ModsTab({
  blurb,
  mods,
  onAskLoop,
}: {
  blurb: string;
  mods: ModsState;
  onAskLoop: (prompt: string) => void;
}): React.ReactElement {
  const {snapshot} = useModUiContext();

  const [section, setSection] = useState<'installed' | 'slots'>('installed');
  const [groupFilter, setGroupFilter] = useState<string>('all');
  const [query, setQuery] = useState('');

  // Surface map & slots catalog state
  const [surface, setSurface] = useState<ModMapSurfaceId>('window');
  const [slotCategory, setSlotCategory] = useState<ModSlotFilter>('all');
  const [slotQuery, setSlotQuery] = useState('');
  const [hoveredSlotId, setHoveredSlotId] = useState<string | null>(null);
  const [selectedSlotId, setSelectedSlotId] = useState<string | null>(null);

  // Dialogs
  const [newModOpen, setNewModOpen] = useState(false);
  const [newModPrompt, setNewModPrompt] = useState('');
  const [newModSlot, setNewModSlot] = useState<ModSlotEntry | null>(null);
  const [newGroupOpen, setNewGroupOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupError, setNewGroupError] = useState<string | null>(null);
  const [groupCreatedNotice, setGroupCreatedNotice] = useState<string | null>(
    null,
  );

  const [exportOpen, setExportOpen] = useState(false);
  const [exportInitialIds, setExportInitialIds] = useState<string[]>([]);
  const [importBundle, setImportBundle] = useState<ModImportPreview | null>(
    null,
  );

  const [draggingBundle, setDraggingBundle] = useState(false);
  const dragDepthRef = useRef(0);
  const [shareNotice, setShareNotice] = useState<string | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);

  const searchRef = useRef<HTMLInputElement>(null);
  const groupTabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const rowButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const view = mods.view;
  const allMods = useMemo(() => view?.mods ?? [], [view]);
  const groups = useMemo(() => view?.groups ?? [], [view]);
  const paused = Boolean(view?.paused);

  const occupancy = useMemo(
    () => computeModSlotOccupancy(allMods, snapshot, paused),
    [allMods, snapshot, paused],
  );

  const attentionMods = useMemo(
    () =>
      allMods.filter(m => m.status === 'needs-review' || m.status === 'error'),
    [allMods],
  );

  const nonEmptyGroups = useMemo(
    () => groups.filter(g => allMods.some(m => m.groupId === g.id)),
    [groups, allMods],
  );

  const filterTabs = useMemo(() => {
    const tabs: Array<{id: string; label: string; badge?: number}> = [
      {id: 'all', label: 'All'},
    ];

    if (attentionMods.length > 0) {
      tabs.push({
        id: '__attention__',
        label: 'Needs attention',
        badge: attentionMods.length,
      });
    }

    for (const g of nonEmptyGroups) {
      tabs.push({id: g.id, label: g.name});
    }

    return tabs;
  }, [nonEmptyGroups, attentionMods.length]);

  const effectiveTab = useMemo(() => {
    if (groupFilter === 'all') return 'all';

    if (groupFilter === '__attention__' && attentionMods.length > 0) {
      return '__attention__';
    }

    if (nonEmptyGroups.some(g => g.id === groupFilter)) {
      return groupFilter;
    }

    return 'all';
  }, [groupFilter, attentionMods.length, nonEmptyGroups]);

  const selectedSlotModIds = useMemo(() => {
    if (!selectedSlotId) return null;
    const list = occupancy.bySlot.get(selectedSlotId) ?? [];

    return new Set(list.map(m => m.id));
  }, [selectedSlotId, occupancy]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();

    return allMods.filter(m => {
      if (selectedSlotModIds && !selectedSlotModIds.has(m.id)) {
        return false;
      }

      if (effectiveTab === '__attention__') {
        if (m.status !== 'needs-review' && m.status !== 'error') return false;
      } else if (effectiveTab !== 'all' && m.groupId !== effectiveTab) {
        return false;
      }

      if (!q) return true;

      return (
        m.name.toLowerCase().includes(q) ||
        m.description.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q)
      );
    });
  }, [allMods, effectiveTab, query, selectedSlotModIds]);

  const grouped = useMemo(() => {
    const byGroup = new Map<string, ModView[]>();

    for (const m of filtered) {
      const list = byGroup.get(m.groupId) ?? [];
      list.push(m);
      byGroup.set(m.groupId, list);
    }

    return groups
      .map(g => ({
        group: g,
        items: byGroup.get(g.id) ?? [],
        allInGroup: allMods.filter(m => m.groupId === g.id),
      }))
      .filter(entry => entry.items.length > 0);
  }, [filtered, groups, allMods]);

  const visibleOrder = useMemo(
    () =>
      effectiveTab === '__attention__'
        ? filtered
        : grouped.flatMap(g => g.items),
    [effectiveTab, filtered, grouped],
  );

  // Slots catalog filtering
  const categorySlots = useMemo(
    () =>
      slotCategory === 'all'
        ? MOD_SLOT_ENTRIES
        : MOD_SLOT_ENTRIES.filter(s => s.category === slotCategory),
    [slotCategory],
  );

  const visibleSlotIds = useMemo(
    () =>
      section === 'slots'
        ? new Set(categorySlots.map(s => s.id))
        : new Set(MOD_SLOT_ENTRIES.map(s => s.id)),
    [section, categorySlots],
  );

  const normalizedSlotQuery = slotQuery.trim().toLowerCase();

  const filteredSlots = useMemo(() => {
    const base = selectedSlotId
      ? MOD_SLOT_ENTRIES.filter(s => s.id === selectedSlotId)
      : categorySlots;

    if (!normalizedSlotQuery) return base;

    return base.filter(s =>
      [s.label, s.description, s.locationHint, s.apiBadge, s.meta]
        .join(' ')
        .toLowerCase()
        .includes(normalizedSlotQuery),
    );
  }, [categorySlots, normalizedSlotQuery, selectedSlotId]);

  const groupedSlots = useMemo(
    () =>
      MOD_SLOT_CATEGORIES.map(cat => ({
        ...cat,
        items: filteredSlots.filter(s => s.category === cat.id),
      })).filter(g => g.items.length > 0),
    [filteredSlots],
  );

  const activeSlotId = hoveredSlotId ?? selectedSlotId;
  const selectedSlot = selectedSlotId
    ? (MOD_SLOT_BY_ID.get(selectedSlotId) ?? null)
    : null;

  const focusSlotSurface = (id: string) => {
    const entry = MOD_SLOT_BY_ID.get(id);

    if (entry && !entry.views.includes(surface)) {
      setSurface(entry.primaryView);
    }
  };

  const toggleSlot = (id: string) => {
    focusSlotSurface(id);
    setSelectedSlotId(prev => (prev === id ? null : id));
  };

  const openNewModForSlot = (slot: ModSlotEntry | null) => {
    setNewModSlot(slot);
    setNewModPrompt('');
    setNewModOpen(true);
  };

  const exportableUserMods = useMemo(
    () => allMods.filter(m => m.scope === 'user' && m.status !== 'error'),
    [allMods],
  );

  const showShareNotice = (message: string) => {
    setShareNotice(message);
    setTimeout(() => {
      setShareNotice(prev => (prev === message ? null : prev));
    }, 5000);
  };

  const openExportDialog = (initialIds: string[] = []) => {
    setExportInitialIds(initialIds);
    setExportOpen(true);
  };

  const handleOpenImportPicker = async () => {
    setShareError(null);
    const res = await mods.openImport();

    if (!res.ok) {
      setShareError(res.error);

      return;
    }

    if (res.preview) {
      setImportBundle(res.preview);
    }
  };

  // Drag-and-drop .werkmod files anywhere while on Settings → Mods.
  useEffect(() => {
    const hasFiles = (e: DragEvent) =>
      Array.from(e.dataTransfer?.types ?? []).includes('Files');

    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current++;
      setDraggingBundle(true);
    };

    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    };

    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setDraggingBundle(false);
    };

    const onDrop = async (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setDraggingBundle(false);

      const file = Array.from(e.dataTransfer?.files ?? []).find(f =>
        f.name.toLowerCase().endsWith(`.${MOD_BUNDLE_EXTENSION}`),
      );

      if (!file) {
        setShareError(`Drop a .${MOD_BUNDLE_EXTENSION} file to import mods.`);

        return;
      }

      if (file.size > MOD_BUNDLE_MAX_BYTES) {
        setShareError('This mod file is too large (25 MB maximum).');

        return;
      }

      setShareError(null);

      try {
        const buffer = await file.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        let binary = '';
        const chunk = 0x8000;

        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
        }

        const res = await mods.openImport({
          base64: btoa(binary),
          filename: file.name,
        });

        if (!res.ok) {
          setShareError(res.error);

          return;
        }

        if (res.preview) setImportBundle(res.preview);
      } catch (err) {
        setShareError(err instanceof Error ? err.message : String(err));
      }
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);

    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [mods]);

  // Keyboard shortcuts: "/" focuses search, ArrowUp/ArrowDown steps through mod rows when focused in the list, Esc closes inspector.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      const dialogOpen =
        newModOpen ||
        newGroupOpen ||
        Boolean(document.querySelector('[role="dialog"]'));

      const typing =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable);

      if (e.key === '/' && !typing && !dialogOpen && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        searchRef.current?.focus();

        return;
      }

      if (e.key === 'Escape' && !dialogOpen) {
        if (mods.inspectorOpen) {
          mods.setInspectorOpen(false);
          e.stopPropagation();

          return;
        }

        if (selectedSlotId && !typing) {
          setSelectedSlotId(null);
          e.stopPropagation();

          return;
        }
      }

      if (typing || visibleOrder.length === 0 || dialogOpen) return;

      const inModRow = Boolean(target?.closest('[data-mod-row-id]'));

      if (inModRow && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        const focusedId = target
          ?.closest<HTMLElement>('[data-mod-row-id]')
          ?.getAttribute('data-mod-row-id');

        const currentId = focusedId ?? mods.selectedId;
        const idx = visibleOrder.findIndex(m => m.id === currentId);
        const nextIdx =
          e.key === 'ArrowDown'
            ? idx < 0
              ? 0
              : Math.min(visibleOrder.length - 1, idx + 1)
            : idx <= 0
              ? 0
              : idx - 1;

        const next = visibleOrder[nextIdx];

        if (next) {
          mods.selectMod(next.id, true);
          rowButtonRefs.current.get(next.id)?.focus();
        }
      }
    }

    // Capture phase so Escape closes the mod inspector before SettingsPage closes Settings.
    window.addEventListener('keydown', onKeyDown, true);

    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [visibleOrder, mods, newModOpen, newGroupOpen, selectedSlotId]);

  function startNewMod(prompt: string) {
    const clean = prompt.trim();
    if (!clean) return;
    const dir = view?.userDir ?? '~/.boxy/mods';
    const slotContext = newModSlot
      ? ` Use the "${newModSlot.label}" slot (${newModSlot.apiBadge}).`
      : '';

    setNewModOpen(false);
    setNewModPrompt('');
    setNewModSlot(null);
    onAskLoop(
      `Create a new Boxy mod in ${dir}/<mod-id>/ with a mod.json manifest and host.ts entrypoint, then reload it with werk_mods so it appears in Settings → Mods right away.${slotContext} What I want it to do: ${clean}`,
    );
  }

  async function submitNewGroup() {
    const clean = newGroupName.trim();
    if (!clean) return;

    if (groups.some(g => g.name.toLowerCase() === clean.toLowerCase())) {
      setNewGroupError(`A group named "${clean}" already exists.`);

      return;
    }

    setNewGroupError(null);
    await mods.createGroup(clean);
    setNewGroupName('');
    setNewGroupOpen(false);
    setGroupCreatedNotice(clean);
    setTimeout(() => {
      setGroupCreatedNotice(prev => (prev === clean ? null : prev));
    }, 4500);
  }

  const renderModRow = (mod: ModView) => {
    const selected = mods.inspectorOpen && mods.selectedId === mod.id;
    const dimmed = paused || (!mod.enabled && mod.status !== 'error');
    const RowIcon = modIcon(mod.icon);
    const modSlots = occupancy.byMod.get(mod.id) ?? [];

    return (
      <ItemRow
        key={mod.id}
        data-mod-row-id={mod.id}
        className={cn(
          '-mx-5 !px-5 first:rounded-t-(--radius-card) last:rounded-b-(--radius-card) max-md:-mx-3.5 max-md:!px-3.5',
          selected ? 'bg-selected hover:!bg-selected' : 'hover:!bg-floor-hover',
        )}
      >
        <ItemMain>
          <button
            ref={el => {
              if (el) rowButtonRefs.current.set(mod.id, el);
              else rowButtonRefs.current.delete(mod.id);
            }}
            type="button"
            onClick={() => mods.selectMod(mod.id, true)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-(--radius-xs) text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
          >
            <ItemIcon
              className={cn(
                'border border-hairline-soft bg-surface text-ink',
                dimmed && 'opacity-60',
              )}
            >
              <RowIcon className="size-4" />
            </ItemIcon>
            <ItemText>
              <ItemName className={cn(dimmed && 'text-muted-ink')}>
                {mod.name}
              </ItemName>
              <ItemDetail
                className={cn(mod.status === 'error' && 'text-error-ink')}
              >
                {rowDetail(mod, view?.workspaces ?? [])}
              </ItemDetail>
            </ItemText>
          </button>
          <div className="flex shrink-0 items-center gap-3">
            {modSlots.length > 0 && (
              <span className="hidden type-caption text-muted-soft tabular-nums sm:inline">
                {modSlots.length} {modSlots.length === 1 ? 'slot' : 'slots'}
              </span>
            )}
            {mod.status === 'error' && (
              <Button
                size="sm"
                variant="outline"
                aria-label={`Ask Boxy to fix ${mod.name}`}
                onClick={() =>
                  onAskLoop(
                    `My Boxy mod "${mod.name}" (${mod.id}) stopped working with this error: ${mod.error ?? 'unknown error'}. Please inspect it and fix it.`,
                  )
                }
              >
                <SparklesIcon className="size-3.5" />
                Fix
              </Button>
            )}
            {mod.status === 'needs-review' ? (
              <Button
                size="sm"
                variant="outline"
                aria-label={`Review ${mod.name}`}
                onClick={() => mods.selectMod(mod.id, true)}
              >
                Review
              </Button>
            ) : mod.status === 'error' && !mod.enabled ? null : (
              <Switch
                checked={mod.enabled}
                disabled={paused}
                aria-label={`Toggle ${mod.name}`}
                onCheckedChange={(v: boolean) =>
                  void mods.setEnabled(mod.id, v)
                }
              />
            )}
          </div>
        </ItemMain>
      </ItemRow>
    );
  };

  const activeSearchValue = section === 'installed' ? query : slotQuery;

  return (
    <>
      <SettingsHeader title="Mods" description={blurb}>
        <div className="flex items-center gap-1.5">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="More mod actions"
                  className="text-muted-ink hover:text-ink"
                />
              }
            >
              <MoreHorizontalIcon className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => setNewGroupOpen(true)}>
                <FolderPlusIcon className="size-3.5" />
                New group
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void mods.refresh()}>
                <RefreshCwIcon className="size-3.5" />
                Rescan folders
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void mods.openFolder()}>
                <FolderOpenIcon className="size-3.5" />
                Open mods folder
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <Button
            size="sm"
            variant="outline"
            disabled={exportableUserMods.length === 0}
            onClick={() => openExportDialog()}
          >
            <UploadIcon className="size-3.5" />
            Export
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void handleOpenImportPicker()}
          >
            <DownloadIcon className="size-3.5" />
            Import
          </Button>
          <Button size="sm" onClick={() => openNewModForSlot(selectedSlot)}>
            <PlusIcon className="size-3.5" />
            New mod
          </Button>
        </div>
      </SettingsHeader>

      {(mods.error || shareError) && (
        <Alert variant="destructive" className="mb-4">
          <AlertCircleIcon />
          <AlertDescription>{shareError ?? mods.error}</AlertDescription>
        </Alert>
      )}

      {shareNotice && (
        <div
          role="status"
          className="mb-4 flex items-center justify-between gap-3 rounded-(--radius-control) border border-hairline bg-surface-soft px-3.5 py-2"
        >
          <span className="type-small text-ink">{shareNotice}</span>
          <button
            type="button"
            onClick={() => setShareNotice(null)}
            className="cursor-pointer rounded-(--radius-xs) p-0.5 text-muted-ink hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            aria-label="Dismiss notice"
          >
            <XIcon className="size-3.5" />
          </button>
        </div>
      )}

      {paused && (
        <div className="mb-4 flex items-center justify-between gap-3 rounded-(--radius-control) border border-warning-ink/25 bg-warning-soft px-3.5 py-2.5">
          <span className="type-small text-ink">
            All mods are paused. Individual switches are kept as you left them.
          </span>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => void mods.setPaused(false)}
          >
            Resume
          </Button>
        </div>
      )}

      {groupCreatedNotice && (
        <div
          role="status"
          className="mb-4 flex items-center justify-between gap-3 rounded-(--radius-control) border border-hairline bg-surface-soft px-3.5 py-2"
        >
          <span className="type-small text-ink">
            Group &ldquo;{groupCreatedNotice}&rdquo; created. Assign any mod to
            it from the inspector.
          </span>
          <button
            type="button"
            onClick={() => setGroupCreatedNotice(null)}
            className="cursor-pointer rounded-(--radius-xs) p-0.5 text-muted-ink hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            aria-label="Dismiss notice"
          >
            <XIcon className="size-3.5" />
          </button>
        </div>
      )}

      {/* Interactive surface map at the top, mirroring Settings → Keyboard shortcuts */}
      <div className="border-t border-hairline-soft pt-5">
        <ModSlotMap
          surface={surface}
          onSurfaceChange={setSurface}
          activeSlotId={activeSlotId}
          selectedSlotId={selectedSlotId}
          visibleSlotIds={visibleSlotIds}
          occupancy={occupancy}
          hint={
            section === 'installed'
              ? 'Click any slot to filter installed mods below, or switch to All slots & APIs.'
              : 'Click any slot on the map or below to focus its surface and filter.'
          }
          onHoverSlot={setHoveredSlotId}
          onSelectSlot={toggleSlot}
          onClearSlot={() => setSelectedSlotId(null)}
        />
      </div>

      {/* Section switcher: Installed | All slots & APIs + search */}
      <Tabs
        value={section}
        onValueChange={v => setSection(v as 'installed' | 'slots')}
        className="mt-5 gap-0"
      >
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2 border-b border-hairline-soft @[700px]/settings:flex-nowrap">
          <TabsList
            variant="line"
            aria-label="Mods view"
            className="-mb-px flex h-auto min-w-0 flex-nowrap items-center gap-5 p-0"
          >
            <TabsTrigger
              value="installed"
              className={cn(
                'relative h-auto flex-none shrink-0 cursor-pointer gap-1.5 rounded-none border-0 border-b-2 bg-transparent px-0.5 pt-1 pb-2.5 type-small font-normal transition-colors duration-100 after:hidden focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring',
                section === 'installed'
                  ? 'border-ink font-medium text-ink data-active:text-ink'
                  : 'border-transparent text-muted-ink hover:text-ink',
              )}
            >
              <span>Installed</span>
              <span className="type-caption text-muted-ink tabular-nums">
                {selectedSlotId ? filtered.length : allMods.length}
              </span>
            </TabsTrigger>

            <TabsTrigger
              value="slots"
              className={cn(
                'relative h-auto flex-none shrink-0 cursor-pointer gap-1.5 rounded-none border-0 border-b-2 bg-transparent px-0.5 pt-1 pb-2.5 type-small font-normal transition-colors duration-100 after:hidden focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring',
                section === 'slots'
                  ? 'border-ink font-medium text-ink data-active:text-ink'
                  : 'border-transparent text-muted-ink hover:text-ink',
              )}
            >
              <span>All slots &amp; APIs</span>
              <span className="type-caption text-muted-ink tabular-nums">
                {MOD_SLOT_ENTRIES.length}
              </span>
            </TabsTrigger>
          </TabsList>

          <div className="relative mb-1.5 w-full max-w-[220px] shrink-0">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-ink" />
            <Input
              ref={searchRef}
              value={activeSearchValue}
              onChange={e =>
                section === 'installed'
                  ? setQuery(e.target.value)
                  : setSlotQuery(e.target.value)
              }
              onKeyDown={e => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();

                  if (activeSearchValue) {
                    if (section === 'installed') setQuery('');
                    else setSlotQuery('');
                  } else {
                    searchRef.current?.blur();
                  }
                }
              }}
              placeholder={
                section === 'installed'
                  ? 'Filter mods...'
                  : 'Filter slots & APIs...'
              }
              aria-label={
                section === 'installed'
                  ? 'Filter mods'
                  : 'Filter slots and APIs'
              }
              className="h-8 pr-7 pl-8"
            />
            {activeSearchValue && (
              <button
                type="button"
                onClick={() =>
                  section === 'installed' ? setQuery('') : setSlotQuery('')
                }
                className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer rounded-(--radius-xs) p-0.5 text-muted-ink hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                aria-label="Clear filter"
              >
                <XIcon className="size-3" />
              </button>
            )}
          </div>
        </div>

        <TabsContent value="installed">
          {/* Group / attention filter pills when applicable */}
          {allMods.length > 0 && filterTabs.length > 1 && (
            <div
              role="tablist"
              aria-label="Filter by group"
              className="mt-3 flex flex-wrap items-center gap-1.5"
            >
              {filterTabs.map((tab, idx) => {
                const selected = effectiveTab === tab.id;

                return (
                  <button
                    key={tab.id}
                    ref={el => {
                      groupTabRefs.current[idx] = el;
                    }}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => setGroupFilter(tab.id)}
                    onKeyDown={e => {
                      let nextIdx: number | null = null;
                      if (e.key === 'ArrowRight')
                        nextIdx = (idx + 1) % filterTabs.length;
                      else if (e.key === 'ArrowLeft')
                        nextIdx =
                          (idx - 1 + filterTabs.length) % filterTabs.length;
                      else if (e.key === 'Home') nextIdx = 0;
                      else if (e.key === 'End') nextIdx = filterTabs.length - 1;

                      if (nextIdx !== null) {
                        e.preventDefault();
                        setGroupFilter(filterTabs[nextIdx]!.id);
                        groupTabRefs.current[nextIdx]?.focus();
                      }
                    }}
                    className={cn(
                      'inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5 type-caption transition-colors duration-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring',
                      selected
                        ? 'border-hairline bg-surface font-medium text-ink'
                        : 'border-transparent text-muted-ink hover:bg-floor-hover hover:text-ink',
                    )}
                  >
                    <span>{tab.label}</span>
                    {tab.badge !== undefined && (
                      <span className="text-warning-ink tabular-nums">
                        {tab.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {allMods.length === 0 && !mods.loading ? (
            <SettingsSection
              className="border-t-0"
              title="Installed"
              hint="Your personal and workspace mods appear here."
              hintTitle={view?.userDir}
            >
              <SettingsCard>
                <div className="flex flex-col items-center py-8 text-center">
                  <p className="type-small font-medium text-ink">No mods yet</p>
                  <p className="mt-1 max-w-sm type-small text-muted-ink">
                    {selectedSlot
                      ? `Build a mod for ${selectedSlot.label}, or drop a folder into your mods directory.`
                      : 'Ask Boxy to build a mod — like a Telegram bridge or a custom notification — or drop a folder into your mods directory.'}
                  </p>
                  <div className="mt-4 flex items-center gap-2">
                    <Button
                      size="sm"
                      data-mods-new-button=""
                      onClick={() => openNewModForSlot(selectedSlot)}
                    >
                      <PlusIcon className="size-3.5" />
                      {selectedSlot
                        ? `Build a mod for ${selectedSlot.label}`
                        : 'Ask Boxy to build a mod'}
                    </Button>
                  </div>
                </div>
              </SettingsCard>
            </SettingsSection>
          ) : effectiveTab === '__attention__' ? (
            filtered.length === 0 ? (
              <div className="py-10 text-center type-small text-muted-ink">
                No mods match that filter.
              </div>
            ) : (
              <SettingsSection className="border-t-0" title="Needs attention">
                <SettingsCard>{filtered.map(renderModRow)}</SettingsCard>
              </SettingsSection>
            )
          ) : grouped.length === 0 ? (
            <div className="mt-4 flex flex-col items-center justify-center gap-2.5 rounded-(--radius-card) border border-hairline bg-surface/30 py-8 text-center">
              <p className="m-0 type-small text-muted-ink">
                {selectedSlot && selectedSlotModIds?.size === 0
                  ? `No active mods use ${selectedSlot.label} yet.`
                  : 'No mods match that filter.'}
              </p>
              {selectedSlot && selectedSlotModIds?.size === 0 && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => openNewModForSlot(selectedSlot)}
                >
                  <PlusIcon className="size-3.5" />
                  Build a mod for {selectedSlot.label}
                </Button>
              )}
            </div>
          ) : (
            grouped.map(({group, items, allInGroup}, index) => {
              const anyEnabled = allInGroup.some(m => m.enabled);
              // One mod has its own switch; the group's is only worth showing for several.
              const canToggle =
                !paused && allInGroup.filter(m => m.approved).length > 1;

              const exportableGroupIds = allInGroup
                .filter(m => m.scope === 'user' && m.status !== 'error')
                .map(m => m.id);

              return (
                <SettingsSection
                  key={group.id}
                  className={index === 0 ? 'border-t-0' : undefined}
                  title={group.name}
                  hint={
                    (canToggle || exportableGroupIds.length > 0) && (
                      <span className="inline-flex items-center gap-3">
                        {canToggle && (
                          <button
                            type="button"
                            aria-label={`${anyEnabled ? 'Turn off' : 'Turn on'} all mods in ${group.name}`}
                            onClick={() =>
                              void mods.setGroupEnabled(group.id, !anyEnabled)
                            }
                            className="cursor-pointer rounded-(--radius-xs) text-muted-ink underline-offset-2 transition-colors hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                          >
                            {anyEnabled ? 'Turn all off' : 'Turn all on'}
                          </button>
                        )}
                        {exportableGroupIds.length > 0 && (
                          <button
                            type="button"
                            aria-label={`Export mods in ${group.name}`}
                            onClick={() => openExportDialog(exportableGroupIds)}
                            className="cursor-pointer rounded-(--radius-xs) text-muted-ink underline-offset-2 transition-colors hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                          >
                            Export
                          </button>
                        )}
                      </span>
                    )
                  }
                >
                  <SettingsCard>{items.map(renderModRow)}</SettingsCard>
                </SettingsSection>
              );
            })
          )}

          {allMods.length > 0 && (
            <SettingsSection title="Safety">
              <SettingsCard>
                <SettingsRow
                  title="Pause all mods"
                  description="Your individual switches stay as they are."
                >
                  <Switch
                    checked={paused}
                    onCheckedChange={(v: boolean) => void mods.setPaused(v)}
                    aria-label="Pause all mods"
                  />
                </SettingsRow>
              </SettingsCard>
            </SettingsSection>
          )}
        </TabsContent>
        <TabsContent value="slots">
          <ModSlotsCatalogList
            slotCategory={slotCategory}
            onSelectCategory={cat => {
              setSlotCategory(cat);
              setSelectedSlotId(null);
              if (cat === 'runtime') setSurface('runtime');
            }}
            groupedSlots={groupedSlots}
            selectedSlotId={selectedSlotId}
            onHoverSlot={setHoveredSlotId}
            onToggleSlot={toggleSlot}
            onAddMod={openNewModForSlot}
            onResetFilters={() => {
              setSlotCategory('all');
              setSlotQuery('');
              setSelectedSlotId(null);
            }}
          />
        </TabsContent>
      </Tabs>

      <Dialog
        open={newModOpen}
        onOpenChange={open => {
          setNewModOpen(open);

          if (!open) {
            setNewModPrompt('');
            setNewModSlot(null);
          }
        }}
      >
        <DialogContent className="gap-4 sm:max-w-[500px]">
          <DialogHeader>
            <DialogTitle>
              {newModSlot
                ? `Build a mod for ${newModSlot.label}`
                : 'Ask Boxy to build a mod'}
            </DialogTitle>
            <DialogDescription>
              {newModSlot ? (
                <>
                  Describe what you want this mod to do. Boxy will scaffold it
                  and wire up <code>{newModSlot.apiBadge}</code>.
                </>
              ) : (
                'Describe what you want Boxy to automate or connect. Boxy will create the mod folder for you.'
              )}
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label
                htmlFor="new-mod-prompt"
                className="type-caption text-muted-ink"
              >
                What should this mod do?
              </Label>
              <Textarea
                id="new-mod-prompt"
                autoFocus
                rows={3}
                value={newModPrompt}
                onChange={e => setNewModPrompt(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    startNewMod(newModPrompt);
                  }
                }}
                placeholder={
                  newModSlot
                    ? newModSlot.promptHint
                    : 'e.g. Send me a Telegram message whenever a task finishes, and let me reply from there'
                }
                className="resize-none rounded-(--radius-control) bg-surface type-small"
              />
            </div>
            {!newModSlot && (
              <div className="flex flex-wrap items-center gap-1.5">
                {STARTER_IDEAS.map(idea => (
                  <button
                    key={idea.title}
                    type="button"
                    onClick={() => setNewModPrompt(idea.prompt)}
                    className="cursor-pointer rounded-full border border-hairline-soft bg-surface-soft px-2.5 py-0.5 type-caption text-muted-ink transition-colors hover:border-hairline hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                  >
                    {idea.title}
                  </button>
                ))}
              </div>
            )}
          </div>

          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setNewModPrompt('');
                setNewModSlot(null);
                setNewModOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={!newModPrompt.trim()}
              onClick={() => startNewMod(newModPrompt)}
            >
              <SparklesIcon className="size-3.5" />
              Build with Boxy
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={newGroupOpen}
        onOpenChange={open => {
          setNewGroupOpen(open);

          if (!open) {
            setNewGroupName('');
            setNewGroupError(null);
          }
        }}
      >
        <DialogContent className="gap-4 sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle>New mod group</DialogTitle>
            <DialogDescription>
              Group related mods together so you can find and toggle them at
              once.
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-1.5">
            <Label
              htmlFor="new-group-name"
              className="type-caption text-muted-ink"
            >
              Group name
            </Label>
            <Input
              id="new-group-name"
              autoFocus
              value={newGroupName}
              onChange={e => {
                setNewGroupName(e.target.value);
                if (newGroupError) setNewGroupError(null);
              }}
              onKeyDown={e => {
                if (e.key === 'Enter') void submitNewGroup();
              }}
              placeholder="e.g. Git & PRs"
            />
            {newGroupError && (
              <p className="type-caption text-error-ink">{newGroupError}</p>
            )}
          </div>

          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setNewGroupName('');
                setNewGroupError(null);
                setNewGroupOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={!newGroupName.trim()}
              onClick={() => void submitNewGroup()}
            >
              Create group
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {exportOpen && (
        <ExportModsDialog
          open={exportOpen}
          onOpenChange={setExportOpen}
          mods={allMods}
          groups={groups}
          initialSelectedIds={exportInitialIds}
          onExport={async (modIds, includeSettings) => {
            const res = await mods.exportMods(modIds, includeSettings);

            if (res.ok && !res.cancelled) {
              showShareNotice(
                res.count === 1
                  ? 'Exported 1 mod.'
                  : `Exported ${res.count} mods.`,
              );
            }

            return res;
          }}
        />
      )}

      {importBundle && (
        <ImportModsDialog
          key={importBundle.token}
          open={Boolean(importBundle)}
          onOpenChange={next => {
            if (!next) setImportBundle(null);
          }}
          bundle={importBundle}
          onDiscard={() => mods.discardImport(importBundle.token)}
          onImport={async items => {
            const res = await mods.applyImport(importBundle.token, items);
            if (!res.ok) return res;
            const {importedCount, needsSetupCount} = res.result;
            const base =
              importedCount === 1
                ? 'Added 1 mod.'
                : `Added ${importedCount} mods.`;

            showShareNotice(
              needsSetupCount > 0
                ? `${base} ${needsSetupCount} ${needsSetupCount === 1 ? 'stays' : 'stay'} off until you add its key.`
                : base,
            );

            return {ok: true as const};
          }}
        />
      )}

      {draggingBundle && <ModDropOverlay />}
    </>
  );
}
