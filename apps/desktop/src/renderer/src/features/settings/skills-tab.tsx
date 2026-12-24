import type {
  InspectSkillRepoResult,
  SkillInfo,
  SkillSourceEntry,
  SkillSourcePlugin,
  SkillSourcesView,
  SkillsView,
} from '@n8n-werk/protocol';
import {
  AlertCircleIcon,
  CheckIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  FolderIcon,
  FolderOpenIcon,
  GitBranchIcon,
  Loader2Icon,
  RefreshCwIcon,
  SearchIcon,
  SparklesIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react';
import {useCallback, useEffect, useMemo, useState} from 'react';

import {PlusIcon} from '@/components/icons';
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
  SettingsSection,
} from '@/components/settings-group';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {Input} from '@/components/ui/input';
import {Switch} from '@/components/ui/switch';
import {Tabs, TabsList, TabsTrigger} from '@/components/ui/tabs';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {McpLogo} from '@/features/mcp';
import {notifySkillsChanged} from '@/features/skills';
import {host, local} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify, showNotice} from '@/lib/notify';
import {cn} from '@/lib/utils';

function formatRelativeTime(iso?: string): string | null {
  if (!iso) return null;
  const ms = Date.now() - Date.parse(iso);
  if (Number.isNaN(ms) || ms < 0) return 'Synced just now';
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return 'Synced just now';
  if (mins < 60) return `Synced ${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `Synced ${hrs}h ago`;
  const days = Math.floor(hrs / 24);

  return `Synced ${days}d ago`;
}

function SourceIcon({kind}: {kind: SkillSourceEntry['kind']}) {
  if (kind === 'git') return <GitBranchIcon className="size-4" />;

  return <FolderIcon className="size-4" />;
}

export function SkillsTab({blurb}: {blurb: string}) {
  const [sourcesView, setSourcesView] = useState<SkillSourcesView | null>(null);
  const [skillsView, setSkillsView] = useState<SkillsView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [query, setQuery] = useState('');
  const [locationFilter, setLocationFilter] = useState<string>('all');
  const [syncingId, setSyncingId] = useState<string | 'all' | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<SkillSourceEntry | null>(
    null,
  );

  // Add / Edit Plugins dialog state
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogMode, setDialogMode] = useState<'git' | 'folder'>('git');
  const [dialogStep, setDialogStep] = useState<'input' | 'plugins'>('input');
  const [editingSource, setEditingSource] = useState<SkillSourceEntry | null>(
    null,
  );

  const [repoInput, setRepoInput] = useState('');
  const [folderInput, setFolderInput] = useState('');
  const [inspected, setInspected] = useState<InspectSkillRepoResult | null>(
    null,
  );

  const [selectedPlugins, setSelectedPlugins] = useState<string[]>([]);
  const [expandedPlugins, setExpandedPlugins] = useState<
    Record<string, boolean>
  >({});

  const [dialogBusy, setDialogBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);

  const refreshSkills = useCallback(async (): Promise<SkillsView | null> => {
    try {
      const next = await host.skills({});
      setSkillsView(next);

      return next;
    } catch {
      // Non-fatal: sources view still works
      return null;
    }
  }, []);

  useEffect(() => {
    let live = true;

    const load = async () => {
      try {
        const [src, sk] = await Promise.all([
          host.skillSources(),
          host.skills({}),
        ]);

        if (!live) return;
        setSourcesView(src);
        setSkillsView(sk);
        setLoadError(null);
      } catch (err) {
        if (live) setLoadError(ipcErrorMessage(err));
      }
    };

    void load();
    const offMcp = host.onMcpChanged(() => void load());
    const onFocus = () => void load();
    window.addEventListener('focus', onFocus);

    return () => {
      live = false;
      offMcp();
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  const applySources = useCallback(
    async (next: SkillSourcesView): Promise<SkillsView | null> => {
      setSourcesView(next);
      notifySkillsChanged();

      return await refreshSkills();
    },
    [refreshSkills],
  );

  const sources = sourcesView?.sources ?? [];
  const detected = sourcesView?.detected ?? [];
  const allSkills = useMemo(() => skillsView?.skills ?? [], [skillsView]);

  const locations = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];

    for (const s of allSkills) {
      if (!seen.has(s.location)) {
        seen.add(s.location);
        out.push(s.location);
      }
    }

    return out;
  }, [allSkills]);

  const effectiveLocationFilter =
    locationFilter !== 'all' && locations.includes(locationFilter)
      ? locationFilter
      : 'all';

  const filteredSkills = useMemo(() => {
    const q = query.trim().toLowerCase();

    return allSkills.filter(s => {
      if (
        effectiveLocationFilter !== 'all' &&
        s.location !== effectiveLocationFilter
      )
        return false;
      if (!q) return true;

      return (
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.location.toLowerCase().includes(q)
      );
    });
  }, [allSkills, effectiveLocationFilter, query]);

  const openAddDialog = () => {
    setEditingSource(null);
    setDialogMode('git');
    setDialogStep('input');
    setRepoInput('');
    setFolderInput('');
    setInspected(null);
    setSelectedPlugins([]);
    setExpandedPlugins({});
    setDialogError(null);
    setDialogOpen(true);
  };

  const openPluginEditor = (source: SkillSourceEntry) => {
    setEditingSource(source);
    setDialogMode('git');
    setDialogStep('plugins');
    setRepoInput(source.target);
    setInspected(null);
    setSelectedPlugins(
      source.enabledPlugins ?? (source.plugins ?? []).map(p => p.id),
    );

    setExpandedPlugins({});
    setDialogError(null);
    setDialogOpen(true);
  };

  const handleChooseFolder = async () => {
    const picked = await local()?.pickFolders();

    if (picked && picked[0]) {
      setFolderInput(picked[0]);
      setDialogError(null);
    }
  };

  const handleInspectRepo = async () => {
    const url = repoInput.trim();
    if (!url) return;
    setDialogBusy(true);
    setDialogError(null);

    try {
      const result = await host.inspectSkillRepo({url});

      if (result.plugins.length > 0) {
        setInspected(result);
        setSelectedPlugins(result.plugins.map(p => p.id));
        setExpandedPlugins({});
        setDialogStep('plugins');
      } else if (result.skills.length > 0) {
        // Flat repository with no plugins: add it right away
        const next = await host.addSkillSource({kind: 'git', url});
        applySources(next);
        setDialogOpen(false);
      } else {
        setDialogError(
          'No SKILL.md files or plugins were found in that repository.',
        );
      }
    } catch (err) {
      setDialogError(ipcErrorMessage(err));
    } finally {
      setDialogBusy(false);
    }
  };

  const handleCommitDialog = async () => {
    setDialogBusy(true);
    setDialogError(null);
    const prevIds = new Set(sources.map(s => s.id));

    try {
      if (editingSource) {
        const next = await host.updateSkillSource({
          id: editingSource.id,
          enabledPlugins: selectedPlugins,
        });

        await applySources(next);
        setDialogOpen(false);
        notify(`Updated plugins for ${editingSource.name}`);

        return;
      }

      if (dialogMode === 'git') {
        const next = await host.addSkillSource({
          kind: 'git',
          url: repoInput.trim(),
          ...(selectedPlugins.length > 0
            ? {enabledPlugins: selectedPlugins}
            : {}),
        });

        await applySources(next);
        setDialogOpen(false);
        const added = next.sources.find(s => !prevIds.has(s.id));
        const name = added?.name ?? inspected?.name ?? repoInput.trim();
        const count = added?.skills.length ?? 0;
        notify(
          count > 0
            ? `Added ${name} (${count} ${count === 1 ? 'skill' : 'skills'})`
            : `Added ${name}`,
        );
      } else {
        const next = await host.addSkillSource({
          kind: 'folder',
          path: folderInput.trim(),
        });

        await applySources(next);
        setDialogOpen(false);
        const added = next.sources.find(s => !prevIds.has(s.id));
        const name = added?.name ?? folderInput.trim();
        const count = added?.skills.length ?? 0;
        notify(
          count > 0
            ? `Added ${name} (${count} ${count === 1 ? 'skill' : 'skills'})`
            : `Added ${name}`,
        );
      }
    } catch (err) {
      setDialogError(ipcErrorMessage(err));
    } finally {
      setDialogBusy(false);
    }
  };

  const handleSync = async (id?: string) => {
    const target = id ? sources.find(s => s.id === id) : undefined;
    const noticeId = `skills-sync:${id ?? 'all'}:${Date.now()}`;
    const prevSkillCount = target
      ? target.skills.length
      : sources
          .filter(s => s.kind === 'git' && s.enabled)
          .reduce((sum, s) => sum + s.skills.length, 0);

    setSyncingId(id ?? 'all');
    showNotice({
      id: noticeId,
      tone: 'busy',
      sticky: true,
      title: target
        ? `Syncing ${target.name}...`
        : 'Syncing skill repositories...',
    });

    try {
      const next = await host.syncSkillSource(id);
      await applySources(next);

      if (target) {
        const updated = next.sources.find(s => s.id === target.id);

        if (updated?.error) {
          showNotice({
            id: noticeId,
            tone: 'error',
            title: `Failed to sync ${target.name}`,
            code: updated.error,
            duration: 8000,
          });

          return;
        }

        const delta =
          (updated?.skills.length ?? prevSkillCount) - prevSkillCount;

        showNotice({
          id: noticeId,
          tone: 'done',
          title:
            delta !== 0
              ? `Synced ${target.name} (${delta > 0 ? `+${delta}` : delta} ${Math.abs(delta) === 1 ? 'skill' : 'skills'})`
              : `${target.name} is up to date`,
        });
      } else {
        const gitSources = next.sources.filter(
          s => s.kind === 'git' && s.enabled,
        );

        const failed = gitSources.filter(s => s.error);

        if (failed.length > 0) {
          showNotice({
            id: noticeId,
            tone: 'error',
            title:
              failed.length === gitSources.length
                ? 'Failed to sync skill repositories'
                : `Synced with ${failed.length} ${failed.length === 1 ? 'error' : 'errors'}`,
            code: failed.map(s => `${s.name}: ${s.error}`).join('\n'),
            duration: 8000,
          });

          return;
        }

        const nextSkillCount = gitSources.reduce(
          (sum, s) => sum + s.skills.length,
          0,
        );

        const delta = nextSkillCount - prevSkillCount;
        const n = gitSources.length;
        showNotice({
          id: noticeId,
          tone: 'done',
          title:
            delta !== 0
              ? `Synced ${n} ${n === 1 ? 'repository' : 'repositories'} (${delta > 0 ? `+${delta}` : delta} ${Math.abs(delta) === 1 ? 'skill' : 'skills'})`
              : `All ${n} ${n === 1 ? 'repository is' : 'repositories are'} up to date`,
        });
      }
    } catch (err) {
      showNotice({
        id: noticeId,
        tone: 'error',
        title: target
          ? `Failed to sync ${target.name}`
          : 'Failed to sync skill repositories',
        code: ipcErrorMessage(err),
        duration: 8000,
      });
    } finally {
      setSyncingId(null);
    }
  };

  const handleToggleSource = async (
    source: SkillSourceEntry,
    enabled: boolean,
  ) => {
    setBusyId(source.id);

    try {
      const next = await host.updateSkillSource({id: source.id, enabled});
      await applySources(next);
      notify(
        enabled ? `Enabled ${source.name}` : `Disabled ${source.name}`,
        'info',
      );
    } catch (err) {
      notify(ipcErrorMessage(err), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmRemove = async () => {
    if (!removeTarget) return;
    const target = removeTarget;
    setBusyId(target.id);

    try {
      const next = await host.removeSkillSource(target.id);
      await applySources(next);
      setRemoveTarget(null);
      notify(`Removed ${target.name}`, 'info');
    } catch (err) {
      notify(ipcErrorMessage(err), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleConnectDetected = async (item: {
    id: string;
    name: string;
    path: string;
    skills: unknown[];
  }) => {
    setBusyId(item.id);
    const prevAvailable = allSkills.length;

    try {
      const next = await host.addSkillSource({
        kind: 'folder',
        path: item.path,
        name: item.name,
        detected: true,
      });

      const nextSkills = await applySources(next);
      const addedAvailable =
        (nextSkills?.skills.length ?? prevAvailable) - prevAvailable;

      if (addedAvailable <= 0 && item.skills.length > 0) {
        showNotice({
          tone: 'info',
          title: `Connected ${item.name}`,
          lines: [
            'All skills in this folder are already available from another source.',
          ],
        });
      } else if (addedAvailable > 0) {
        notify(
          `Connected ${item.name} (+${addedAvailable} ${addedAvailable === 1 ? 'skill' : 'skills'})`,
        );
      } else {
        notify(`Connected ${item.name}`);
      }
    } catch (err) {
      notify(ipcErrorMessage(err), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleDismissDetected = async (item: {id: string; name: string}) => {
    setBusyId(item.id);

    try {
      const next = await host.dismissDetectedSkillSource(item.id);
      await applySources(next);
      notify(`Dismissed ${item.name}`, 'info');
    } catch (err) {
      notify(ipcErrorMessage(err), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleOpenSkill = async (
    skill: SkillInfo,
    action: 'open' | 'reveal',
  ) => {
    try {
      await local()?.openSkill({file: skill.file, action});
    } catch (err) {
      notify(ipcErrorMessage(err), 'error');
    }
  };

  const activePlugins: SkillSourcePlugin[] = editingSource
    ? (editingSource.plugins ?? [])
    : (inspected?.plugins ?? []);

  const togglePlugin = (id: string) => {
    setSelectedPlugins(prev =>
      prev.includes(id) ? prev.filter(p => p !== id) : [...prev, id],
    );
  };

  const toggleExpandPlugin = (id: string) => {
    setExpandedPlugins(prev => ({...prev, [id]: !prev[id]}));
  };

  const selectedSkillCount = activePlugins
    .filter(p => selectedPlugins.includes(p.id))
    .reduce((sum, p) => sum + p.skills.length, 0);

  return (
    <>
      <SettingsHeader title="Skills" description={blurb} />

      {loadError && (
        <div className="mb-4 flex items-center gap-2 rounded-(--radius-control) border border-danger/30 bg-danger/10 px-3 py-2 type-small text-danger">
          <AlertCircleIcon className="size-4 shrink-0" />
          <span>{loadError}</span>
        </div>
      )}

      {detected.length > 0 && (
        <SettingsSection
          title="Detected"
          hint="Found in other tools on this Mac."
        >
          <SettingsCard>
            {detected.map(item => (
              <ItemRow key={item.id}>
                <ItemMain>
                  <ItemIcon>
                    <SparklesIcon className="size-4" />
                  </ItemIcon>
                  <ItemText>
                    <ItemName>{item.name}</ItemName>
                    <ItemDetail>
                      {item.detail} · {item.skills.length}{' '}
                      {item.skills.length === 1 ? 'skill' : 'skills'}
                    </ItemDetail>
                  </ItemText>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      size="sm"
                      disabled={busyId === item.id}
                      onClick={() => void handleConnectDetected(item)}
                    >
                      Connect
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      title="Dismiss"
                      disabled={busyId === item.id}
                      onClick={() => void handleDismissDetected(item)}
                    >
                      <XIcon className="size-3.5 text-muted-ink" />
                    </Button>
                  </div>
                </ItemMain>
              </ItemRow>
            ))}
          </SettingsCard>
        </SettingsSection>
      )}

      <SettingsSection
        title={
          <>
            Sources <SettingsCount>{sources.length}</SettingsCount>
          </>
        }
        hint="Git repos sync on demand. Local folders are read live on every turn."
        actions={
          <div className="flex w-full items-center justify-end gap-2">
            {sources.some(s => s.kind === 'git') && (
              <Button
                size="sm"
                variant="outline"
                disabled={syncingId !== null}
                onClick={() => void handleSync()}
              >
                <RefreshCwIcon
                  className={cn(
                    'size-3.5',
                    syncingId === 'all' && 'animate-spin',
                  )}
                />
                Sync all
              </Button>
            )}
            <Button size="sm" onClick={openAddDialog}>
              <PlusIcon className="size-3.5" />
              Add source
            </Button>
          </div>
        }
      >
        <SettingsCard>
          {sources.map(source => {
            const skills = source.skills;
            const syncedLabel =
              source.kind === 'git'
                ? formatRelativeTime(source.lastSyncedAt)
                : 'Watched live';

            const isSyncing =
              syncingId === source.id ||
              (syncingId === 'all' && source.kind === 'git' && source.enabled);

            return (
              <ItemRow key={source.id}>
                <ItemMain>
                  <ItemIcon>
                    <SourceIcon kind={source.kind} />
                  </ItemIcon>
                  <ItemText>
                    <ItemName
                      className={cn(!source.enabled && 'text-muted-ink')}
                    >
                      {source.name}
                    </ItemName>
                    <ItemDetail>
                      {source.detail} ·{' '}
                      {skills.length > 0 ? (
                        <TooltipProvider delay={120}>
                          <Tooltip>
                            <TooltipTrigger
                              render={<button type="button" />}
                              className="-mx-1 inline-flex cursor-default items-center rounded-[4px] px-1 py-0.5 text-inherit transition-colors hover:bg-floor-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                            >
                              {skills.length}{' '}
                              {skills.length === 1 ? 'skill' : 'skills'}
                            </TooltipTrigger>
                            <TooltipContent
                              side="bottom"
                              align="start"
                              sideOffset={6}
                              className="w-72 max-w-[300px] flex-col items-stretch gap-0 overflow-hidden rounded-(--radius-md) border border-hairline bg-surface p-0 font-normal shadow-[0_10px_30px_rgb(0_0_0/28%),inset_0_1px_0_rgb(255_255_255/6%)]"
                            >
                              <div className="flex items-center justify-between gap-2 border-b border-hairline-soft px-3 py-2">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <span className="text-muted-ink [&>svg]:size-3.5">
                                    <SourceIcon kind={source.kind} />
                                  </span>
                                  <span className="truncate type-caption font-medium text-ink">
                                    {source.name}
                                  </span>
                                </div>
                                <span className="shrink-0 text-[11px] text-muted-ink tabular-nums">
                                  {skills.length}{' '}
                                  {skills.length === 1 ? 'skill' : 'skills'}
                                </span>
                              </div>

                              <div className="flex flex-col divide-y divide-hairline-soft/60 px-2 py-1">
                                {skills.slice(0, 6).map(sk => (
                                  <div
                                    key={`${sk.plugin ?? ''}/${sk.name}`}
                                    className="flex items-start gap-2 px-1.5 py-1.5"
                                  >
                                    <SparklesIcon className="mt-0.5 size-3.5 shrink-0 text-muted-ink" />
                                    <div className="min-w-0 flex-1">
                                      <div className="flex items-center justify-between gap-2">
                                        <span className="truncate text-[12px] leading-4 font-medium text-ink">
                                          {sk.name}
                                        </span>
                                        {sk.plugin && (
                                          <span className="shrink-0 rounded-[4px] bg-floor-hover px-1.5 py-0.5 text-[10px] leading-3 text-muted-ink">
                                            {sk.plugin}
                                          </span>
                                        )}
                                      </div>
                                      <p className="mt-0.5 line-clamp-1 text-[11px] leading-4 text-muted-ink">
                                        {sk.description}
                                      </p>
                                    </div>
                                  </div>
                                ))}
                              </div>

                              {skills.length > 6 && (
                                <div className="border-t border-hairline-soft bg-surface-card/40 px-3 py-1.5 text-[11px] text-muted-ink">
                                  +{skills.length - 6} more in Available skills
                                </div>
                              )}
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                      ) : (
                        <span>0 skills</span>
                      )}
                      {syncedLabel ? ` · ${syncedLabel}` : ''}
                    </ItemDetail>
                    {source.error && (
                      <div className="mt-1 flex items-center gap-1 text-[11px] text-danger">
                        <AlertCircleIcon className="size-3 shrink-0" />
                        <span className="truncate">{source.error}</span>
                      </div>
                    )}
                  </ItemText>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {source.plugins && source.plugins.length > 0 && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-muted-ink hover:text-ink"
                        onClick={() => openPluginEditor(source)}
                      >
                        {
                          (
                            source.enabledPlugins ??
                            source.plugins.map(p => p.id)
                          ).length
                        }{' '}
                        of {source.plugins.length} plugins
                        <ChevronRightIcon className="size-3.5" />
                      </Button>
                    )}
                    {source.kind === 'git' && (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        title="Sync now"
                        disabled={syncingId !== null}
                        className="text-muted-ink hover:text-ink"
                        onClick={() => void handleSync(source.id)}
                      >
                        <RefreshCwIcon
                          className={cn(
                            'size-3.5',
                            isSyncing && 'animate-spin',
                          )}
                        />
                      </Button>
                    )}
                    {!source.builtIn && (
                      <>
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          title="Remove source"
                          disabled={busyId === source.id}
                          className="text-muted-ink hover:text-danger"
                          onClick={() => setRemoveTarget(source)}
                        >
                          <Trash2Icon className="size-3.5" />
                        </Button>
                        <Switch
                          checked={source.enabled}
                          disabled={busyId === source.id}
                          onCheckedChange={checked =>
                            void handleToggleSource(source, checked)
                          }
                          aria-label={`Toggle ${source.name}`}
                        />
                      </>
                    )}
                  </div>
                </ItemMain>
              </ItemRow>
            );
          })}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={
          <>
            Available skills <SettingsCount>{allSkills.length}</SettingsCount>
          </>
        }
        hint="Skills loaded across your enabled sources and built-in folders."
        actions={
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <div className="relative min-w-[220px] max-w-[300px] flex-1">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-ink" />
              <Input
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="Filter skills..."
                className="h-8 pl-8"
              />
            </div>
            {locations.length > 1 && (
              <div className="flex flex-wrap items-center gap-1">
                <Button
                  size="sm"
                  variant={
                    effectiveLocationFilter === 'all' ? 'secondary' : 'ghost'
                  }
                  className={cn(
                    effectiveLocationFilter !== 'all' && 'text-muted-ink',
                  )}
                  onClick={() => setLocationFilter('all')}
                >
                  All
                </Button>
                {locations.map(loc => (
                  <Button
                    key={loc}
                    size="sm"
                    variant={
                      effectiveLocationFilter === loc ? 'secondary' : 'ghost'
                    }
                    className={cn(
                      effectiveLocationFilter !== loc && 'text-muted-ink',
                    )}
                    onClick={() => setLocationFilter(loc)}
                  >
                    {loc.includes('/') && !loc.startsWith('~')
                      ? loc.split('/').at(-1)
                      : loc}
                  </Button>
                ))}
              </div>
            )}
          </div>
        }
      >
        <SettingsCard>
          {filteredSkills.length === 0 ? (
            <div className="py-8 text-center type-small text-muted-ink">
              {allSkills.length === 0
                ? 'No skills loaded yet. Add a Git repository or local folder above.'
                : 'No skills match that filter.'}
            </div>
          ) : (
            filteredSkills.map(skill => {
              const colon =
                skill.scope === 'mcp' ? skill.name.indexOf(':') : -1;

              const mcpServer = colon > 0 ? skill.name.slice(0, colon) : null;
              const displayName =
                mcpServer !== null ? skill.name.slice(colon + 1) : skill.name;

              return (
                <ItemRow key={`${skill.scope}:${skill.file}`}>
                  <ItemMain>
                    <ItemText>
                      <div className="flex items-center gap-2">
                        <ItemName>{displayName}</ItemName>
                        <span className="inline-flex min-w-0 items-center gap-1 truncate type-caption text-muted-ink">
                          {skill.scope === 'mcp' && (
                            <McpLogo server={mcpServer ?? ''} size={13} />
                          )}
                          <span className="truncate">{skill.location}</span>
                        </span>
                      </div>
                      <ItemDetail>{skill.description}</ItemDetail>
                    </ItemText>
                    {Boolean(local()) && skill.scope !== 'mcp' && (
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          title="Open SKILL.md"
                          className="text-muted-ink hover:text-ink"
                          onClick={() => void handleOpenSkill(skill, 'open')}
                        >
                          <ExternalLinkIcon className="size-3.5" />
                        </Button>
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          title="Reveal in Finder"
                          className="text-muted-ink hover:text-ink"
                          onClick={() => void handleOpenSkill(skill, 'reveal')}
                        >
                          <FolderOpenIcon className="size-3.5" />
                        </Button>
                      </div>
                    )}
                  </ItemMain>
                </ItemRow>
              );
            })
          )}
        </SettingsCard>
      </SettingsSection>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-[500px] gap-4">
          <DialogHeader>
            <DialogTitle>
              {editingSource
                ? `Plugins in ${editingSource.name}`
                : dialogStep === 'plugins'
                  ? 'Choose plugins to enable'
                  : 'Add skill source'}
            </DialogTitle>
            <DialogDescription>
              {dialogStep === 'plugins'
                ? 'Enable only the plugins you need. Expand a plugin to inspect its skills.'
                : 'Connect a Git repository or watch a local folder on this Mac.'}
            </DialogDescription>
          </DialogHeader>

          {dialogStep === 'input' ? (
            <div className="flex flex-col gap-4">
              <Tabs
                value={dialogMode}
                onValueChange={v => {
                  setDialogMode(v as 'git' | 'folder');
                  setDialogError(null);
                }}
              >
                <TabsList className="w-full">
                  <TabsTrigger value="git" className="flex-1 gap-1.5">
                    <GitBranchIcon className="size-3.5" />
                    Git repository
                  </TabsTrigger>
                  <TabsTrigger value="folder" className="flex-1 gap-1.5">
                    <FolderIcon className="size-3.5" />
                    Local folder
                  </TabsTrigger>
                </TabsList>
              </Tabs>

              {dialogMode === 'git' ? (
                <div className="flex flex-col gap-2">
                  <label className="type-small font-medium text-ink">
                    Repository URL
                  </label>
                  <Input
                    type="url"
                    value={repoInput}
                    onChange={e => {
                      setRepoInput(e.target.value);
                      setDialogError(null);
                    }}
                    onKeyDown={e => {
                      if (
                        e.key === 'Enter' &&
                        repoInput.trim() &&
                        !dialogBusy
                      ) {
                        void handleInspectRepo();
                      }
                    }}
                    placeholder="https://github.com/owner/repo"
                    disabled={dialogBusy}
                  />
                  <p className="type-caption text-muted-ink">
                    Uses your existing Git or SSH credentials. Supports
                    marketplace manifests and flat SKILL.md folders.
                  </p>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  <label className="type-small font-medium text-ink">
                    Folder
                  </label>
                  <div className="flex items-center gap-2">
                    <Input
                      value={folderInput}
                      onChange={e => {
                        setFolderInput(e.target.value);
                        setDialogError(null);
                      }}
                      onKeyDown={e => {
                        if (
                          e.key === 'Enter' &&
                          folderInput.trim() &&
                          !dialogBusy
                        ) {
                          void handleCommitDialog();
                        }
                      }}
                      placeholder="~/dev/team-skills"
                      className="flex-1"
                      disabled={dialogBusy}
                    />
                    {Boolean(local()) && (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={dialogBusy}
                        onClick={() => void handleChooseFolder()}
                      >
                        <FolderOpenIcon className="size-3.5" />
                        Choose...
                      </Button>
                    )}
                  </div>
                  <p className="type-caption text-muted-ink">
                    Read live on every turn. Changes to files in this folder
                    apply immediately.
                  </p>
                </div>
              )}

              {dialogError && (
                <div className="flex items-start gap-2 rounded-(--radius-control) border border-danger/30 bg-danger/10 px-3 py-2 type-caption text-danger">
                  <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />
                  <span>{dialogError}</span>
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2 rounded-(--radius-control) border border-hairline-soft bg-surface-card/60 px-3 py-2">
                <div className="flex min-w-0 items-center gap-2">
                  <GitBranchIcon className="size-3.5 shrink-0 text-muted-ink" />
                  <span className="truncate type-small font-medium text-ink">
                    {editingSource?.name ?? inspected?.name}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {activePlugins.length > 1 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 px-2 type-caption text-muted-ink hover:text-ink"
                      onClick={() =>
                        setSelectedPlugins(
                          selectedPlugins.length === activePlugins.length
                            ? []
                            : activePlugins.map(p => p.id),
                        )
                      }
                    >
                      {selectedPlugins.length === activePlugins.length
                        ? 'Deselect all'
                        : 'Select all'}
                    </Button>
                  )}
                  {!editingSource && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 px-2 type-caption text-muted-ink hover:text-ink"
                      onClick={() => {
                        setDialogStep('input');
                        setDialogError(null);
                      }}
                    >
                      Change
                    </Button>
                  )}
                </div>
              </div>

              <div className="flex max-h-[360px] flex-col divide-y divide-hairline-soft overflow-y-auto rounded-(--radius-card) border border-hairline">
                {activePlugins.map(plugin => {
                  const checked = selectedPlugins.includes(plugin.id);
                  const expanded = Boolean(expandedPlugins[plugin.id]);

                  return (
                    <div key={plugin.id} className="flex flex-col">
                      <div className="flex items-start gap-2.5 px-3 py-2.5 transition-colors hover:bg-floor-hover/70">
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={checked}
                          aria-label={`Toggle ${plugin.name} plugin`}
                          onClick={() => togglePlugin(plugin.id)}
                          className={cn(
                            'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors',
                            checked
                              ? 'border-ink bg-ink text-floor'
                              : 'border-hairline bg-transparent hover:border-muted-ink',
                          )}
                        >
                          {checked && <CheckIcon className="size-3" />}
                        </button>

                        <button
                          type="button"
                          onClick={() => toggleExpandPlugin(plugin.id)}
                          className="flex min-w-0 flex-1 items-start justify-between gap-2 text-left"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="type-small font-medium text-ink">
                                {plugin.name}
                              </span>
                              <span className="type-caption text-muted-ink">
                                {plugin.skills.length}{' '}
                                {plugin.skills.length === 1
                                  ? 'skill'
                                  : 'skills'}
                              </span>
                            </div>
                            {plugin.description && (
                              <p
                                className={cn(
                                  'type-caption text-muted-ink',
                                  !expanded && 'line-clamp-2',
                                )}
                              >
                                {plugin.description}
                              </p>
                            )}
                          </div>
                          <ChevronRightIcon
                            className={cn(
                              'mt-0.5 size-4 shrink-0 text-muted-ink transition-transform duration-150',
                              expanded && 'rotate-90',
                            )}
                          />
                        </button>
                      </div>

                      {expanded && (
                        <div className="border-t border-hairline-soft bg-surface-card/40 py-1.5 pr-3 pl-9.5">
                          <div className="flex flex-col divide-y divide-hairline-soft/60">
                            {plugin.skills.map(skill => (
                              <div key={skill.name} className="py-1.5">
                                <div className="type-caption font-medium text-ink">
                                  {skill.name}
                                </div>
                                <div className="line-clamp-2 type-caption text-muted-ink">
                                  {skill.description}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {dialogError && (
                <div className="flex items-start gap-2 rounded-(--radius-control) border border-danger/30 bg-danger/10 px-3 py-2 type-caption text-danger">
                  <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />
                  <span>{dialogError}</span>
                </div>
              )}
            </div>
          )}

          <DialogFooter className="items-center sm:justify-between">
            {dialogStep === 'plugins' ? (
              <span className="type-caption text-muted-ink">
                {selectedPlugins.length}{' '}
                {selectedPlugins.length === 1 ? 'plugin' : 'plugins'} ·{' '}
                {selectedSkillCount}{' '}
                {selectedSkillCount === 1 ? 'skill' : 'skills'}
              </span>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-2">
              <Button
                variant="ghost"
                disabled={dialogBusy}
                onClick={() => setDialogOpen(false)}
              >
                Cancel
              </Button>
              {dialogStep === 'input' && dialogMode === 'git' ? (
                <Button
                  disabled={!repoInput.trim() || dialogBusy}
                  onClick={() => void handleInspectRepo()}
                >
                  {dialogBusy && (
                    <Loader2Icon className="size-3.5 animate-spin" />
                  )}
                  {dialogBusy ? 'Inspecting...' : 'Inspect repo'}
                </Button>
              ) : (
                <Button
                  disabled={
                    dialogBusy ||
                    (dialogStep === 'plugins'
                      ? selectedPlugins.length === 0
                      : !folderInput.trim())
                  }
                  onClick={() => void handleCommitDialog()}
                >
                  {dialogBusy && (
                    <Loader2Icon className="size-3.5 animate-spin" />
                  )}
                  {dialogBusy
                    ? editingSource
                      ? 'Saving...'
                      : 'Adding...'
                    : editingSource
                      ? 'Save plugins'
                      : 'Add source'}
                </Button>
              )}
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={removeTarget !== null}
        onOpenChange={open => {
          if (!open && busyId !== removeTarget?.id) setRemoveTarget(null);
        }}
      >
        <DialogContent className="sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle>Remove {removeTarget?.name}?</DialogTitle>
            <DialogDescription>
              {removeTarget?.kind === 'git'
                ? 'This removes the source and deletes its local clone from Boxy. Your remote repository is not affected.'
                : 'Boxy will stop loading skills from this folder. The files on disk will not be deleted.'}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="ghost"
              disabled={busyId === removeTarget?.id}
              onClick={() => setRemoveTarget(null)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={busyId === removeTarget?.id}
              onClick={() => void handleConfirmRemove()}
            >
              {busyId === removeTarget?.id && (
                <Loader2Icon className="size-3.5 animate-spin" />
              )}
              {busyId === removeTarget?.id ? 'Removing...' : 'Remove'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
