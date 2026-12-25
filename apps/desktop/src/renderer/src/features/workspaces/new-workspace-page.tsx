import type {SourceInput} from '@n8n-werk/protocol/host-api/inputs';
import type {
  GitHubReposResult,
  WorkspaceIcon,
} from '@n8n-werk/protocol/host-api/types';
import {randomWorkspaceIcon} from '@n8n-werk/protocol/host-api/workspace-icons';
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  GitBranchIcon,
  Loader2Icon,
  LockIcon,
  SearchIcon,
  TerminalIcon,
  XIcon,
} from 'lucide-react';
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {InfoHint} from '@/components/info-hint';
import {
  ItemDetail,
  ItemIcon,
  ItemMain,
  ItemName,
  ItemRow,
  ItemText,
} from '@/components/item-row';
import {Page, PageActions, PageBody, PageForm} from '@/components/page';
import {
  SettingsCard,
  SettingsCount,
  SettingsGroup,
  SettingsGroupHead,
  SettingsGroupTitle,
} from '@/components/settings-group';
import {Alert, AlertDescription} from '@/components/ui/alert';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {Input} from '@/components/ui/input';
import {WorkspaceMcpSection} from '@/features/mcp';
import {host, local} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {platformUi} from '@/lib/platform';
import {blockLeave} from '@/lib/unsaved-changes';
import {cn} from '@/lib/utils';

import {WorkspaceIconPicker} from './project-icon';
import {draftName, useWslDistros} from './sources';
import {sortWslDistros, wslPickerMode} from './wsl-picker-pure';

type WorkspaceItem =
  | {
      id: string;
      kind: 'folder';
      name: string;
      path: string;
    }
  | {
      id: string;
      kind: 'github';
      name: string;
      fullName: string;
      url: string;
      /** True when selected from the GitHub repo list (cloned via `gh repo clone`). */
      fromPicker: boolean;
      /** Null means App data (defaultCloneDir). */
      parentDir: string | null;
    }
  | {
      id: string;
      kind: 'blank';
      name: string;
      /** Null means App data (defaultWorkspaceDir). */
      parentDir: string | null;
      /** True while the folder name tracks the workspace name above. */
      autoSynced: boolean;
    };

const tildify = (p: string) =>
  p.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');

function parseGitUrl(
  raw: string,
): {name: string; fullName: string; url: string} | null {
  const text = raw.trim();
  if (!/^(https?:\/\/|ssh:\/\/|git@)[^\s]+$/.test(text)) return null;
  const cleaned = text.replace(/\/+$/, '').replace(/\.git$/i, '');
  const parts = cleaned.split(/[/:]/).filter(Boolean);
  const name = parts.at(-1);
  const owner = parts.at(-2);
  if (!name) return null;

  return {
    name,
    fullName: owner ? `${owner}/${name}` : name,
    url: text,
  };
}

function slugifyFolder(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
}

function formatRelativeTime(iso: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffMin = Math.max(1, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  const diffMonths = Math.floor(diffDays / 30);

  return `${diffMonths}mo ago`;
}

export function NewWorkspacePage({onClose}: {onClose: () => void}) {
  const [name, setName] = useState('');
  const [icon, setIcon] = useState<WorkspaceIcon | null>(() =>
    randomWorkspaceIcon(),
  );

  const [items, setItems] = useState<WorkspaceItem[]>([]);
  const [picker, setPicker] = useState<'github' | 'blank' | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // GitHub repos + default App data paths
  const [ghState, setGhState] = useState<GitHubReposResult | null>(null);
  const [ghLoading, setGhLoading] = useState(true);

  // GitHub picker state (single-select)
  const [query, setQuery] = useState('');
  const [selectedUrl, setSelectedUrl] = useState<string | null>(null);
  const [cloneParentDir, setCloneParentDir] = useState<string | null>(null);

  // New folder sub-view state
  const [customBlankName, setCustomBlankName] = useState<string | null>(null);
  const [blankParentDir, setBlankParentDir] = useState<string | null>(null);
  const wslDistros = useWslDistros();
  const sortedWsl = useMemo(() => sortWslDistros(wslDistros), [wslDistros]);
  const wslMode = wslPickerMode(sortedWsl);
  const mountedRef = useRef(true);
  const allowLeave = useRef(false);

  useEffect(() => {
    mountedRef.current = true;

    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Prevent navigating away while cloning/creating so a finished clone can't close another editor.
  useEffect(() => {
    if (!saving) return;

    return blockLeave(() => !allowLeave.current);
  }, [saving]);

  useEffect(() => {
    const api = local();
    if (!api) return;
    let cancelled = false;

    void api
      .listGitHubRepos()
      .then(result => {
        if (!cancelled) {
          setGhState(result);
          setGhLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) setGhLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const parsedUrl = useMemo(() => parseGitUrl(query), [query]);

  const filteredRepos = useMemo(() => {
    const repos = ghState?.repos ?? [];
    const q = query.trim().toLowerCase();
    if (!q || parsedUrl) return repos;

    return repos.filter(r => r.fullName.toLowerCase().includes(q));
  }, [ghState, query, parsedUrl]);

  const ui = platformUi(host.platform);

  const defaultClonePath = ghState?.defaultCloneDir
    ? tildify(ghState.defaultCloneDir)
    : `${ui.appDataDir}${ui.pathSep}repos`;

  const defaultWorkspacePath = ghState?.defaultWorkspaceDir
    ? tildify(ghState.defaultWorkspaceDir)
    : `${ui.appDataDir}${ui.pathSep}workspaces`;

  const derivedBlankSlug = slugifyFolder(name);
  const blankFolderInput = customBlankName ?? derivedBlankSlug;
  const effectiveBlankSlug = slugifyFolder(blankFolderInput);

  const handleNameChange = (next: string) => {
    setName(next);
    const nextSlug = slugifyFolder(next) || 'my-workspace';
    setItems(prev => {
      const otherIds = new Set(
        prev.filter(i => !(i.kind === 'blank' && i.autoSynced)).map(i => i.id),
      );

      return prev.map(item => {
        if (item.kind !== 'blank' || !item.autoSynced) return item;
        const nextId = `blank:${item.parentDir ?? 'appdata'}/${nextSlug}`;
        if (otherIds.has(nextId)) return item;
        otherIds.add(nextId);

        return {...item, id: nextId, name: nextSlug};
      });
    });
  };

  const openLocalFolders = async (defaultPath?: string) => {
    const picked = (await local()?.pickFolders(defaultPath)) ?? [];
    if (!picked.length) return;
    setError(null);
    setItems(prev => {
      const seen = new Set(prev.map(i => i.id));
      const fresh: WorkspaceItem[] = [];

      for (const p of picked) {
        const id = `folder:${p}`;
        if (seen.has(id)) continue;
        seen.add(id);
        fresh.push({
          id,
          kind: 'folder',
          name: draftName({kind: 'folder', path: p}),
          path: p,
        });
      }

      return [...prev, ...fresh];
    });

    setPicker(null);
  };

  const chooseCustomParent = async (target: 'clone' | 'blank') => {
    const [picked] = (await local()?.pickFolders()) ?? [];
    if (!picked) return;
    if (target === 'clone') setCloneParentDir(picked);
    else setBlankParentDir(picked);
  };

  const buildPendingBlankItem = (): WorkspaceItem | null => {
    if (!effectiveBlankSlug) return null;

    return {
      id: `blank:${blankParentDir ?? 'appdata'}/${effectiveBlankSlug}`,
      kind: 'blank',
      name: effectiveBlankSlug,
      parentDir: blankParentDir,
      autoSynced: customBlankName === null,
    };
  };

  const buildPendingGithubItem = (): WorkspaceItem | null => {
    if (parsedUrl) {
      return {
        id: `github:${parsedUrl.url}`,
        kind: 'github',
        name: parsedUrl.name,
        fullName: parsedUrl.fullName,
        url: parsedUrl.url,
        fromPicker: false,
        parentDir: cloneParentDir,
      };
    }

    if (selectedUrl) {
      const repo = filteredRepos.find(r => r.url === selectedUrl);

      if (repo) {
        return {
          id: `github:${repo.url}`,
          kind: 'github',
          name: repo.name,
          fullName: repo.fullName,
          url: repo.url,
          fromPicker: true,
          parentDir: cloneParentDir,
        };
      }
    }

    return null;
  };

  const commitBlankFolder = () => {
    const nextItem = buildPendingBlankItem();
    if (!nextItem) return;
    setError(null);
    setItems(prev =>
      prev.some(i => i.id === nextItem.id) ? prev : [...prev, nextItem],
    );

    if (!name.trim() && customBlankName?.trim()) {
      setName(customBlankName.trim());
    }

    setCustomBlankName(null);
    setPicker(null);
  };

  const commitGithubSelection = () => {
    const nextItem = buildPendingGithubItem();
    if (!nextItem) return;
    setError(null);
    setItems(prev =>
      prev.some(i => i.id === nextItem.id) ? prev : [...prev, nextItem],
    );

    setSelectedUrl(null);
    setQuery('');
    setPicker(null);
  };

  const removeItem = (id: string) => {
    setError(null);
    setItems(prev => prev.filter(i => i.id !== id));
  };

  const pendingBlank = picker === 'blank' ? buildPendingBlankItem() : null;
  const pendingGh = picker === 'github' ? buildPendingGithubItem() : null;
  const effectiveItems = useMemo(() => {
    const list = [...items];
    const pending = pendingGh ?? pendingBlank;
    if (pending && !list.some(i => i.id === pending.id)) list.push(pending);

    return list;
  }, [items, pendingGh, pendingBlank]);

  const willClone = effectiveItems.some(i => i.kind === 'github');
  const existingDirs = useMemo(
    () => items.flatMap(i => (i.kind === 'folder' ? [i.path] : [])),
    [items],
  );

  const inferredName =
    items[0]?.name ??
    pendingGh?.name ??
    (picker === 'blank' && blankFolderInput.trim()
      ? blankFolderInput.trim()
      : null) ??
    'Workspace name';

  const save = async () => {
    if (saving) return;
    const api = local();
    if (!api) return;

    if (effectiveItems.length === 0) {
      setError('Add a folder, clone a repository, or create a new folder.');

      return;
    }

    setError(null);
    setSaving(true);

    const working = [...effectiveItems];
    // Commit any inline pending item into the visible list while saving.
    setItems(working);
    setPicker(null);
    setSelectedUrl(null);
    setQuery('');
    setCustomBlankName(null);

    const resolvedSources: SourceInput[] = [];

    try {
      for (let i = 0; i < working.length; i++) {
        const item = working[i]!;

        if (item.kind === 'folder') {
          resolvedSources.push({kind: 'folder', path: item.path});
          continue;
        }

        let resolvedPath: string;

        if (item.kind === 'blank') {
          resolvedPath = await api.createWorkspaceFolder({
            name: item.name,
            parentDir: item.parentDir,
          });
        } else {
          resolvedPath = await api.cloneGitHubRepo({
            url: item.url,
            githubRepo: item.fromPicker ? item.fullName : null,
            parentDir: item.parentDir,
          });
        }

        resolvedSources.push({kind: 'folder', path: resolvedPath});
        // Replace succeeded pending item with the resolved local folder so a retry never re-clones it.
        working[i] = {
          id: `folder:${resolvedPath}`,
          kind: 'folder',
          name: item.name,
          path: resolvedPath,
        };

        setItems([...working]);
      }

      await host.createWorkspace({
        name: name.trim(),
        sources: resolvedSources,
        icon,
        warnSharedCommits: false,
        memoryOff: false,
      });

      if (mountedRef.current) {
        allowLeave.current = true;
        onClose();
        allowLeave.current = false;
      }
    } catch (err) {
      if (mountedRef.current) setError(ipcErrorMessage(err));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void save();
  };

  const formatItemDetail = (
    item: WorkspaceItem,
  ): {short: string; full: string} => {
    if (item.kind === 'folder') {
      return {short: tildify(item.path), full: item.path};
    }

    if (item.kind === 'blank') {
      if (item.parentDir) {
        const full = `${item.parentDir}/${item.name}`;

        return {short: tildify(full), full};
      }

      return {
        short: `App data/workspaces/${item.name}`,
        full: `${defaultWorkspacePath}/${item.name}`,
      };
    }

    if (item.parentDir) {
      const full = `${item.parentDir}/${item.name}`;

      return {short: `${item.fullName} → ${tildify(full)}`, full};
    }

    return {
      short: `${item.fullName} → App data/repos/${item.name}`,
      full: `${defaultClonePath}/${item.name}`,
    };
  };

  return (
    <Page
      className="max-w-[600px] pt-[9vh]"
      onKeyDown={e => {
        if (e.key !== 'Escape' || saving) return;

        if (picker) {
          e.preventDefault();
          setPicker(null);
        } else {
          onClose();
        }
      }}
    >
      <PageBody>
        <header className="mb-1 flex items-center gap-1.5">
          <h1 className="type-body-strong text-ink">New workspace</h1>
          <InfoHint label="About workspaces" contentClassName="max-w-64">
            Keeps threads, memory, and files together. Boxy only reads and edits
            files you add here.
          </InfoHint>
        </header>

        <PageForm onSubmit={onSubmit} inert={saving}>
          <SettingsCard className="px-3.5 py-2.5">
            <div className="flex items-center gap-2.5">
              <WorkspaceIconPicker value={icon} onChange={setIcon} />
              <Input
                id="project-name"
                aria-label="Workspace name"
                className="h-8 flex-1 !border-transparent !bg-transparent px-1.5 type-body font-medium shadow-none focus-visible:!border-hairline focus-visible:!bg-canvas/50"
                value={name}
                onChange={e => handleNameChange(e.target.value)}
                placeholder={inferredName}
                autoFocus
              />
            </div>
          </SettingsCard>

          <SettingsGroup>
            <SettingsGroupHead>
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <SettingsGroupTitle>Files &amp; repos</SettingsGroupTitle>
                {items.length > 0 && (
                  <SettingsCount>{items.length}</SettingsCount>
                )}
                <InfoHint
                  label="About files and repos"
                  contentClassName="max-w-64"
                >
                  Add local folders, clone from GitHub, or create a new folder.
                  Commands run in the first item.
                </InfoHint>
              </div>
            </SettingsGroupHead>

            {picker === 'blank' ? (
              <SettingsCard className="overflow-hidden p-0">
                <div className="flex items-center justify-between border-b border-hairline-soft px-4 py-2.5">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setCustomBlankName(null);
                        setPicker(null);
                      }}
                      className="inline-flex items-center gap-1 rounded-(--radius-xs) px-1 py-0.5 type-small text-muted-ink transition-colors hover:text-ink"
                    >
                      <ArrowLeftIcon size={13} />
                      Back
                    </button>
                    <span className="text-hairline">/</span>
                    <span className="type-small font-medium text-ink">
                      New folder
                    </span>
                    <InfoHint
                      label="How new folders work"
                      contentClassName="max-w-64"
                    >
                      Creates an empty folder on this computer when you create
                      this workspace. Renaming the workspace later won&apos;t
                      move or rename it on disk.
                    </InfoHint>
                  </div>
                </div>

                <div className="flex flex-col gap-3 px-4 py-4">
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor="new-folder-name"
                        className="type-caption font-medium text-muted-ink"
                      >
                        Folder name
                      </label>
                      {customBlankName === null ? (
                        <span className="type-caption text-muted-ink">
                          Matches workspace name
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setCustomBlankName(null)}
                          className="type-caption text-muted-ink underline underline-offset-2 hover:text-ink"
                        >
                          Sync with workspace name
                        </button>
                      )}
                    </div>
                    <Input
                      id="new-folder-name"
                      autoFocus
                      value={blankFolderInput}
                      onChange={e => setCustomBlankName(e.target.value)}
                      placeholder="my-workspace"
                      className="h-8 font-mono text-xs"
                    />
                  </div>

                  <div
                    title={`${blankParentDir ? tildify(blankParentDir) : defaultWorkspacePath}/${effectiveBlankSlug || 'my-workspace'}`}
                    className="flex items-center gap-2 rounded-(--radius-sm) border border-hairline-soft bg-canvas/60 px-3 py-2 type-caption text-muted-ink"
                  >
                    <FolderPlusIcon size={13} className="shrink-0 text-ink" />
                    <span className="min-w-0 truncate font-mono text-ink">
                      {blankParentDir
                        ? tildify(blankParentDir)
                        : 'App data/workspaces'}
                      /{effectiveBlankSlug || 'my-workspace'}
                    </span>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-3 border-t border-hairline-soft bg-surface/40 px-4 py-2.5">
                  <div className="flex min-w-0 flex-1 items-center gap-1.5 type-caption text-muted-ink">
                    <span className="shrink-0">Save to</span>
                    <span
                      title={blankParentDir ?? defaultWorkspacePath}
                      className={cn(
                        'min-w-0 truncate text-ink',
                        blankParentDir && 'font-mono',
                      )}
                    >
                      {blankParentDir ? tildify(blankParentDir) : 'App data'}
                    </span>
                    <button
                      type="button"
                      onClick={() => void chooseCustomParent('blank')}
                      className="shrink-0 text-muted-ink underline underline-offset-2 transition-colors hover:text-ink"
                    >
                      Choose folder…
                    </button>
                    {blankParentDir && (
                      <button
                        type="button"
                        onClick={() => setBlankParentDir(null)}
                        className="shrink-0 text-muted-ink hover:text-ink"
                        aria-label="Reset to App data"
                        title="Reset to App data"
                      >
                        <XIcon size={11} />
                      </button>
                    )}
                    <InfoHint
                      size={12}
                      label="Folder location"
                      contentClassName="max-w-64 break-all"
                    >
                      {blankParentDir
                        ? `Stored in ${tildify(blankParentDir)}.`
                        : `Stored in ${defaultWorkspacePath}. Pick another folder anytime.`}
                    </InfoHint>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="shrink-0"
                    disabled={!effectiveBlankSlug}
                    onClick={commitBlankFolder}
                  >
                    Add folder
                  </Button>
                </div>
              </SettingsCard>
            ) : picker === 'github' ? (
              <SettingsCard className="overflow-hidden p-0">
                <div className="flex items-center justify-between border-b border-hairline-soft px-4 py-2.5">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setPicker(null)}
                      className="inline-flex items-center gap-1 rounded-(--radius-xs) px-1 py-0.5 type-small text-muted-ink transition-colors hover:text-ink"
                    >
                      <ArrowLeftIcon size={13} />
                      Back
                    </button>
                    <span className="text-hairline">/</span>
                    <span className="type-small font-medium text-ink">
                      Clone from GitHub
                    </span>
                    <InfoHint
                      label="How cloning works"
                      contentClassName="max-w-64"
                    >
                      Clones a local copy so Boxy can branch, diff, and open
                      pull requests.
                    </InfoHint>
                  </div>
                  {ghState?.status === 'connected' && (
                    <span className="inline-flex items-center gap-1.5 type-caption text-muted-ink">
                      <span className="size-1.5 rounded-full bg-success-ink" />
                      GitHub connected
                    </span>
                  )}
                </div>

                <div className="border-b border-hairline-soft px-3 py-2">
                  <div className="relative flex items-center">
                    <SearchIcon
                      size={14}
                      className="pointer-events-none absolute left-2.5 text-muted-ink"
                    />
                    <Input
                      autoFocus
                      value={query}
                      onChange={e => {
                        const next = e.target.value;
                        setQuery(next);

                        if (parseGitUrl(next)) {
                          setSelectedUrl(null);
                        } else if (selectedUrl) {
                          const q = next.trim().toLowerCase();
                          const stillVisible = (ghState?.repos ?? []).some(
                            r =>
                              r.url === selectedUrl &&
                              (!q || r.fullName.toLowerCase().includes(q)),
                          );

                          if (!stillVisible) setSelectedUrl(null);
                        }
                      }}
                      placeholder="Search repos or paste a Git URL…"
                      aria-label="Search repositories or paste Git URL"
                      className="h-8 !border-transparent !bg-transparent pl-8 type-small shadow-none focus-visible:!border-transparent focus-visible:ring-0"
                    />
                    {query && (
                      <button
                        type="button"
                        onClick={() => setQuery('')}
                        className="p-1 text-muted-ink hover:text-ink"
                        aria-label="Clear search"
                      >
                        <XIcon size={13} />
                      </button>
                    )}
                  </div>
                </div>

                {parsedUrl && (
                  <div className="border-b border-hairline-soft bg-surface/50 px-3 py-2">
                    <div className="flex items-center justify-between gap-2 rounded-(--radius-sm) px-2 py-1.5">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <GitBranchIcon
                          size={14}
                          className="shrink-0 text-ink"
                        />
                        <div className="min-w-0">
                          <div className="truncate type-small font-medium text-ink">
                            {parsedUrl.fullName}
                          </div>
                          <div className="truncate type-caption text-muted-ink">
                            {parsedUrl.url}
                          </div>
                        </div>
                      </div>
                      <Badge variant="secondary" className="shrink-0">
                        URL ready
                      </Badge>
                    </div>
                  </div>
                )}

                <div className="max-h-56 overflow-y-auto p-1.5">
                  {ghLoading ? (
                    <div className="flex items-center justify-center gap-2 px-3 py-6 type-small text-muted-ink">
                      <Loader2Icon size={14} className="animate-spin" />
                      Loading repositories…
                    </div>
                  ) : ghState?.status === 'unauthenticated' ? (
                    <div className="px-3 py-6 text-center type-small text-muted-ink">
                      Run{' '}
                      <code className="font-mono text-ink">gh auth login</code>{' '}
                      to browse your GitHub repos, or paste any Git URL above.
                    </div>
                  ) : ghState?.status === 'missing' ? (
                    <div className="px-3 py-6 text-center type-small text-muted-ink">
                      Paste any Git URL above to clone it. Install{' '}
                      <code className="font-mono text-ink">gh</code> to search
                      your GitHub repos here.
                    </div>
                  ) : ghState?.status === 'error' ? (
                    <div className="px-3 py-6 text-center type-small text-muted-ink">
                      Could not load GitHub repos. Paste any Git URL above to
                      clone it.
                    </div>
                  ) : filteredRepos.length === 0 ? (
                    <div className="px-3 py-6 text-center type-small text-muted-ink">
                      No matching repos. Paste any Git URL above to clone it.
                    </div>
                  ) : (
                    filteredRepos.map(repo => {
                      const selected = !parsedUrl && selectedUrl === repo.url;
                      const alreadyAdded = items.some(
                        i => i.id === `github:${repo.url}`,
                      );

                      return (
                        <button
                          key={repo.fullName}
                          type="button"
                          disabled={alreadyAdded}
                          onClick={() =>
                            setSelectedUrl(prev =>
                              prev === repo.url ? null : repo.url,
                            )
                          }
                          className={cn(
                            'flex w-full items-center gap-2.5 rounded-(--radius-sm) px-2.5 py-2 text-left transition-colors',
                            selected
                              ? 'bg-selected text-ink'
                              : 'text-ink hover:bg-floor-hover',
                            alreadyAdded && 'cursor-default opacity-50',
                          )}
                        >
                          <span className="flex size-5 shrink-0 items-center justify-center rounded-(--radius-xs) border border-hairline bg-canvas font-mono text-[10px] font-semibold text-muted-ink">
                            {repo.owner.slice(0, 2).toUpperCase()}
                          </span>
                          <span className="min-w-0 flex-1 truncate type-small">
                            <span className="text-muted-ink">
                              {repo.owner}/
                            </span>
                            <span className="font-medium text-ink">
                              {repo.name}
                            </span>
                          </span>
                          {repo.isPrivate && (
                            <LockIcon
                              size={11}
                              className="shrink-0 text-muted-ink"
                              aria-label="Private"
                            />
                          )}
                          <span className="shrink-0 type-caption text-muted-ink tabular-nums">
                            {alreadyAdded
                              ? 'Added'
                              : formatRelativeTime(repo.updatedAt)}
                          </span>
                          <span
                            className={cn(
                              'flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors',
                              selected
                                ? 'border-ink bg-ink text-canvas'
                                : 'border-hairline',
                            )}
                          >
                            {selected && (
                              <CheckIcon size={10} strokeWidth={3} />
                            )}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>

                <div className="flex items-center justify-between gap-3 border-t border-hairline-soft bg-surface/40 px-4 py-2.5">
                  <div className="flex min-w-0 flex-1 items-center gap-1.5 type-caption text-muted-ink">
                    <span className="shrink-0">Save to</span>
                    <span
                      title={cloneParentDir ?? defaultClonePath}
                      className={cn(
                        'min-w-0 truncate text-ink',
                        cloneParentDir && 'font-mono',
                      )}
                    >
                      {cloneParentDir ? tildify(cloneParentDir) : 'App data'}
                    </span>
                    <button
                      type="button"
                      onClick={() => void chooseCustomParent('clone')}
                      className="shrink-0 text-muted-ink underline underline-offset-2 transition-colors hover:text-ink"
                    >
                      Choose folder…
                    </button>
                    {cloneParentDir && (
                      <button
                        type="button"
                        onClick={() => setCloneParentDir(null)}
                        className="shrink-0 text-muted-ink hover:text-ink"
                        aria-label="Reset to App data"
                        title="Reset to App data"
                      >
                        <XIcon size={11} />
                      </button>
                    )}
                    <InfoHint
                      size={12}
                      label="Clone destination"
                      contentClassName="max-w-64 break-all"
                    >
                      {cloneParentDir
                        ? `Cloned into ${tildify(cloneParentDir)}.`
                        : `Cloned into ${defaultClonePath}. Pick another folder anytime.`}
                    </InfoHint>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="shrink-0"
                    disabled={!pendingGh}
                    onClick={commitGithubSelection}
                  >
                    Add repo
                  </Button>
                </div>
              </SettingsCard>
            ) : items.length === 0 ? (
              <SettingsCard className="overflow-hidden p-0">
                <ChoiceRow
                  icon={<FolderOpenIcon size={15} />}
                  title="Open folder"
                  subtitle="Use an existing folder on this computer"
                  onClick={() => void openLocalFolders()}
                />
                {wslMode === 'single' && (
                  <ChoiceRow
                    icon={<TerminalIcon size={15} />}
                    title={`Open WSL folder (${sortedWsl[0]!.name})`}
                    subtitle="Browse a folder inside your WSL 2 Linux distro"
                    onClick={() =>
                      void openLocalFolders(sortedWsl[0]!.rootPath)
                    }
                  />
                )}
                {wslMode === 'menu' && (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <button
                          type="button"
                          className="group flex w-full cursor-pointer items-center gap-3.5 border-y border-hairline-soft px-4 py-3.5 text-left transition-colors hover:bg-floor-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
                        />
                      }
                    >
                      <span className="flex size-8 shrink-0 items-center justify-center rounded-(--radius-sm) border border-hairline bg-canvas text-muted-ink transition-colors group-hover:text-ink">
                        <TerminalIcon size={15} />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="type-small font-medium text-ink">
                          Open WSL folder
                        </span>
                        <span className="type-caption text-muted-ink">
                          Browse a folder inside a WSL 2 Linux distro
                        </span>
                      </span>
                      <ChevronDownIcon
                        size={14}
                        className="shrink-0 text-muted-ink"
                      />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-[200px]">
                      {sortedWsl.map(distro => (
                        <DropdownMenuItem
                          key={distro.name}
                          onClick={() => void openLocalFolders(distro.rootPath)}
                        >
                          <TerminalIcon className="size-3.5 text-muted-soft" />
                          <span className="flex-1">WSL: {distro.name}…</span>
                          {distro.default && (
                            <span className="text-[11px] text-muted-soft">
                              Default
                            </span>
                          )}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
                <ChoiceRow
                  icon={<GitBranchIcon size={15} />}
                  title="Clone from GitHub"
                  subtitle="Search your repos or paste a URL"
                  badge={
                    ghState?.status === 'connected' ? (
                      <span className="inline-flex items-center gap-1.5 type-caption text-muted-ink">
                        <span className="size-1.5 rounded-full bg-success-ink" />
                        Connected
                      </span>
                    ) : undefined
                  }
                  onClick={() => setPicker('github')}
                />
                <ChoiceRow
                  icon={<FolderPlusIcon size={15} />}
                  title="Create new folder"
                  subtitle="Make an empty folder to start fresh"
                  hint={`Creates a fresh folder on this computer so you don't have to make one in ${ui.fileManager} first.`}
                  onClick={() => setPicker('blank')}
                />
              </SettingsCard>
            ) : (
              <SettingsCard className="overflow-hidden p-0">
                <div className="divide-y divide-hairline-soft">
                  {items.map((item, idx) => {
                    const detail = formatItemDetail(item);

                    return (
                      <ItemRow
                        key={item.id}
                        className="px-4 py-3 hover:bg-transparent"
                      >
                        <ItemMain>
                          <ItemIcon>
                            {item.kind === 'github' ? (
                              <GitBranchIcon size={15} />
                            ) : item.kind === 'blank' ? (
                              <FolderPlusIcon size={15} />
                            ) : (
                              <FolderIcon size={15} />
                            )}
                          </ItemIcon>
                          <ItemText>
                            <span className="flex min-w-0 items-center gap-1.5">
                              <ItemName>{item.name}</ItemName>
                              {item.kind === 'github' && (
                                <Badge
                                  variant="secondary"
                                  className="h-4 px-1.5 text-[10px]"
                                >
                                  Clone
                                </Badge>
                              )}
                              {item.kind === 'blank' && (
                                <Badge
                                  variant="secondary"
                                  className="h-4 px-1.5 text-[10px]"
                                >
                                  New
                                </Badge>
                              )}
                              {idx === 0 && items.length > 1 && (
                                <span className="inline-flex items-center gap-0.5 type-caption text-muted-ink">
                                  Primary
                                  <InfoHint size={11} label="Primary folder">
                                    Commands run here by default.
                                  </InfoHint>
                                </span>
                              )}
                            </span>
                            <ItemDetail title={detail.full}>
                              {detail.short}
                            </ItemDetail>
                          </ItemText>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            title="Remove"
                            onClick={() => removeItem(item.id)}
                          >
                            <XIcon size={13} />
                          </Button>
                        </ItemMain>
                      </ItemRow>
                    );
                  })}
                </div>

                <div className="flex flex-wrap items-center gap-1 border-t border-hairline-soft bg-surface/40 px-3 py-2">
                  {sortedWsl.length > 0 ? (
                    <span className="inline-flex items-center">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 rounded-r-none px-2 type-caption text-muted-ink hover:text-ink"
                        onClick={() => void openLocalFolders()}
                      >
                        <FolderOpenIcon size={13} />
                        Add folder
                      </Button>
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          render={
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              aria-label="Add a WSL 2 folder"
                              className="h-7 rounded-l-none px-1.5 text-muted-ink hover:text-ink"
                            />
                          }
                        >
                          <ChevronDownIcon size={12} />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent
                          align="start"
                          className="min-w-[180px]"
                        >
                          {sortedWsl.map(distro => (
                            <DropdownMenuItem
                              key={distro.name}
                              onClick={() =>
                                void openLocalFolders(distro.rootPath)
                              }
                            >
                              <TerminalIcon className="size-3.5 text-muted-soft" />
                              <span className="flex-1">
                                WSL: {distro.name}…
                              </span>
                              {distro.default && (
                                <span className="text-[11px] text-muted-soft">
                                  Default
                                </span>
                              )}
                            </DropdownMenuItem>
                          ))}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </span>
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 type-caption text-muted-ink hover:text-ink"
                      onClick={() => void openLocalFolders()}
                    >
                      <FolderOpenIcon size={13} />
                      Add folder
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 type-caption text-muted-ink hover:text-ink"
                    onClick={() => setPicker('github')}
                  >
                    <GitBranchIcon size={13} />
                    Clone GitHub repo
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 type-caption text-muted-ink hover:text-ink"
                    onClick={() => setPicker('blank')}
                  >
                    <FolderPlusIcon size={13} />
                    New folder
                  </Button>
                </div>
              </SettingsCard>
            )}
          </SettingsGroup>

          {existingDirs.length > 0 && (
            <WorkspaceMcpSection
              workspaceId="draft"
              workspaceDirs={existingDirs}
            />
          )}

          {error && (
            <Alert variant="destructive">
              <CircleAlertIcon />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          <PageActions>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={saving}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={saving || effectiveItems.length === 0}
            >
              {saving && <Loader2Icon size={13} className="animate-spin" />}
              {saving
                ? willClone
                  ? 'Cloning…'
                  : 'Creating…'
                : willClone
                  ? 'Clone & create'
                  : 'Create workspace'}
            </Button>
          </PageActions>
        </PageForm>
      </PageBody>
    </Page>
  );
}

function ChoiceRow({
  icon,
  title,
  subtitle,
  badge,
  hint,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  subtitle: string;
  badge?: ReactNode;
  hint?: string;
  onClick: () => void;
}) {
  return (
    <div className="group flex w-full items-center transition-colors hover:bg-floor-hover [&+&]:border-t [&+&]:border-hairline-soft">
      <button
        type="button"
        onClick={onClick}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-3.5 px-4 py-3.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <div className="flex size-8 shrink-0 items-center justify-center rounded-(--radius-sm) border border-hairline bg-canvas text-muted-ink transition-colors group-hover:text-ink">
          {icon}
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="type-small font-medium text-ink">{title}</span>
          <span className="type-caption text-muted-ink">{subtitle}</span>
        </div>
        {badge && <div className="shrink-0">{badge}</div>}
      </button>
      {hint && (
        <div className="pr-1">
          <InfoHint
            size={12}
            label={`About ${title}`}
            contentClassName="max-w-60"
          >
            {hint}
          </InfoHint>
        </div>
      )}
      <ChevronRightIcon
        size={14}
        aria-hidden="true"
        className="pointer-events-none mr-4 shrink-0 text-muted-ink/60 transition-transform group-hover:translate-x-0.5 group-hover:text-ink"
      />
    </div>
  );
}
