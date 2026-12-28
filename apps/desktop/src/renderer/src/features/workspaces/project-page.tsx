import type {SourceInput} from '@n8n-werk/protocol/host-api/inputs';
import {
  DEFAULT_WORKTREE_COPY,
  type Workspace,
  type WorkspaceIcon,
  type WorktreeCopy,
  type WorktreeLocation,
  worktreeCopyPatterns,
} from '@n8n-werk/protocol/host-api/types';
import {randomWorkspaceIcon} from '@n8n-werk/protocol/host-api/workspace-icons';
import {
  CircleAlertIcon,
  FolderGit2Icon,
  FolderOpenIcon,
  HardDriveIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import {type FormEvent, useEffect, useMemo, useRef, useState} from 'react';

import {
  ChevronDownIcon,
  FolderIcon,
  PlusIcon,
  TrashIcon,
  XIcon,
} from '@/components/icons';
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
  SettingsGroupHint,
  SettingsGroupTitle,
  SettingsHeader,
  SettingsRow,
} from '@/components/settings-group';
import {SettingsSelect} from '@/components/settings-select';
import {Alert, AlertDescription} from '@/components/ui/alert';
import {Button} from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {Input} from '@/components/ui/input';
import {Switch} from '@/components/ui/switch';
import {UnsavedChanges} from '@/components/unsaved-changes';
import {WorkspaceMcpSection} from '@/features/mcp';
import {useSettings} from '@/features/settings';
import {cachedWorktreeStatus} from '@/features/sidebar/use-worktree-status';
import {host, local, serverFolders} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {blockLeave} from '@/lib/unsaved-changes';
import {cn} from '@/lib/utils';

import {NewWorkspacePage} from './new-workspace-page';
import {projectChanged} from './project-draft';
import {WorkspaceIconPicker} from './project-icon';
import {PROJECT_TABS, type ProjectTabId} from './project-tabs';
import {SourceIcon} from './source-icon';
import {
  addableKinds,
  useWslDistros,
  draftName,
  sourceName,
  repoInput,
  serverFolderInput,
  sourceDetail,
  sourceInput,
  sourceKey,
} from './sources';

interface Draft {
  input: SourceInput;
  name: string;
  problem: string | null;
}

const keyOf = (a: SourceInput) => sourceKey(a);

type CopyMode = 'default' | WorktreeCopy['mode'];

const COPY_MODES: {value: CopyMode; label: string; description: string}[] = [
  {
    value: 'default',
    label: 'Use default',
    description: 'Copy what Settings › Agent lists.',
  },
  {
    value: 'add',
    label: 'Add to default',
    description: 'Copy the default, plus patterns for this workspace.',
  },
  {
    value: 'replace',
    label: 'Replace default',
    description: 'Ignore the default and copy only this workspace’s patterns.',
  },
];

/** A path with the home folder shown as `~`. */
const tildify = (path: string) =>
  path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');

/** The location setting as the menu's value: the picked folder shows as the "choose" item, named for its folder. */
const placeValue = (at: WorktreeLocation | null) =>
  at?.kind === 'repo' ? 'repo' : at?.kind === 'folder' ? 'choose' : 'appdata';

/** Where new worktrees can go, each with the path it means behind its info icon. */
function worktreePlaces(at: WorktreeLocation | null, repo: string) {
  return [
    {
      value: 'appdata',
      label: 'App data',
      icon: <HardDriveIcon size={12} />,
      hint: '~/Library/Application Support/Boxy/worktrees/…',
    },
    {
      value: 'repo',
      label: 'Inside the repo',
      icon: <FolderGit2Icon size={12} />,
      hint: `${repo}/.worktrees/<branch>`,
    },
    at?.kind === 'folder'
      ? {
          value: 'choose',
          label: 'Custom folder',
          icon: <FolderIcon size={12} />,
          hint: `${tildify(at.path)}/${repo}/<branch>`,
        }
      : {
          value: 'choose',
          label: 'Choose a folder…',
          icon: <FolderOpenIcon size={12} />,
          hint: 'Pick any folder on this Mac',
        },
  ];
}

const splitPatterns = (s: string) =>
  s
    .split(',')
    .map(p => p.trim())
    .filter(Boolean);

/** Creates a project, or edits one when `project` is given. Editing uses the settings layout and `tab`. */
interface ProjectPageProps {
  project?: Workspace;
  tab?: ProjectTabId;
  onClose: () => void;
}

export function ProjectPage(props: ProjectPageProps) {
  const [revision, reset] = useState(0);

  return (
    <ProjectEditor
      key={revision}
      {...props}
      onReset={() => reset(n => n + 1)}
    />
  );
}

function ProjectEditor({
  project,
  tab = 'general',
  onClose,
  onReset,
}: ProjectPageProps & {onReset: () => void}) {
  const [name, setName] = useState(project?.name ?? '');
  // A new project starts with a random icon, shown here so it can be changed or reset before creating.
  const [icon, setIcon] = useState<WorkspaceIcon | null>(() =>
    project ? (project.icon ?? null) : randomWorkspaceIcon(),
  );

  const [warnShared, setWarnShared] = useState(
    project?.warnSharedCommits ?? false,
  );

  const [memoryOn, setMemoryOn] = useState(!project?.memoryOff);
  const [wtLocation, setWtLocation] = useState<WorktreeLocation | null>(
    project?.worktreeLocation ?? null,
  );

  const globalCopy = useSettings()?.worktreeCopy ?? DEFAULT_WORKTREE_COPY;
  const [copyMode, setCopyMode] = useState<CopyMode>(
    project?.worktreeCopy?.mode ?? 'default',
  );

  const [ownCopy, setOwnCopy] = useState(
    project?.worktreeCopy?.patterns.join(', ') ?? '',
  );

  const copySetting: WorktreeCopy | null =
    copyMode === 'default'
      ? null
      : {mode: copyMode, patterns: splitPatterns(ownCopy)};

  const copied = worktreeCopyPatterns(globalCopy, copySetting ?? undefined);

  const [drafts, setDrafts] = useState<Draft[]>(
    project?.sources.map(a => ({
      input: sourceInput(a),
      name: a.name,
      problem: a.problem,
    })) ?? [],
  );

  const [error, setError] = useState<string | null>(null);
  /** A repository URL typed into the empty state but not yet added; Create project takes it too. */
  const [pending, setPending] = useState<SourceInput | null>(null);
  const onLaptop = !!local();
  /** Folders work here: on this computer, or on a self-hosted server that has a folder root. */
  const folders = onLaptop || Boolean(serverFolders());
  const firstFolder = drafts.find(d => d.input.kind === 'folder');
  const folderCount = drafts.filter(d => d.input.kind === 'folder').length;
  const draftDirs = useMemo(
    () =>
      drafts.flatMap(d => (d.input.kind === 'folder' ? [d.input.path] : [])),
    [drafts],
  );

  const savedDirs = (project?.sources ?? []).flatMap(s =>
    s.kind === 'folder' ? [s.path] : [],
  );

  const dirsChanged = draftDirs.join('\0') !== savedDirs.join('\0');
  const hasKnownGit = Boolean(
    project &&
    (project.worktrees.length > 0 ||
      project.sources.some(s => s.kind === 'repo' || Boolean(s.repo?.remote))),
  );

  const gitPlacement: 'local' | 'cloud' =
    onLaptop ||
    (Boolean(serverFolders()) &&
      project?.sources.some(s => s.kind === 'folder'))
      ? 'local'
      : 'cloud';

  const [probedGit, setProbedGit] = useState<boolean>(() => {
    if (!project || hasKnownGit) return false;
    const cached = cachedWorktreeStatus(project.id, gitPlacement);

    return cached?.git === true;
  });

  const hasGit = hasKnownGit || probedGit;

  /** Opens the system folder dialog for where new worktrees go; cancelling keeps what was chosen. */
  const chooseWtFolder = async () => {
    const [path] = (await local()?.pickFolders()) ?? [];
    if (path) setWtLocation({kind: 'folder', path});
  };

  const repoName = firstFolder ? sourceName(firstFolder.input) : 'repo';
  const wtPlaces = worktreePlaces(wtLocation, repoName);

  useEffect(() => {
    if (!project || hasKnownGit) return undefined;

    let cancelled = false;
    void host
      .getWorktreeStatus(project.id, gitPlacement)
      .then(status => {
        if (!cancelled) setProbedGit(status.git);
      })
      .catch(() => {
        if (!cancelled) setProbedGit(false);
      });

    return () => {
      cancelled = true;
    };
  }, [project, gitPlacement, hasKnownGit]);

  const add = (inputs: SourceInput[]) => {
    if (!inputs.length) return;
    setError(null);
    setPending(null);
    setDrafts(current => {
      const seen = new Set(current.map(d => keyOf(d.input)));
      const fresh = inputs.filter(i => !seen.has(keyOf(i)));

      return [
        ...current,
        ...fresh.map(input => ({
          input,
          name: draftName(input),
          problem: null,
        })),
      ];
    });
  };

  const sources = drafts.map(d => d.input);
  if (pending && !sources.some(s => keyOf(s) === keyOf(pending)))
    sources.push(pending);
  const input = {
    name: name.trim(),
    sources,
    icon,
    warnSharedCommits: warnShared,
    memoryOff: !memoryOn,
    // Only an existing project shows the field; a new one starts on the default.
    ...(project && {worktreeCopy: copySetting}),
    ...(project && onLaptop && {worktreeLocation: wtLocation}),
  };

  const [initial, setInitial] = useState(input);
  const dirty = !!project && projectChanged(initial, input);
  const [deleting, setDeleting] = useState(false);
  const [saving, setSaving] = useState(false);

  // Where the user tried to go while there were unsaved changes; the dialog is open while it's set.
  const [leaveTo, setLeaveTo] = useState<(() => void) | null>(null);
  const allowLeave = useRef(false);
  useEffect(() => {
    if (!dirty) return;

    return blockLeave(proceed => {
      if (allowLeave.current) return false;
      setLeaveTo(() => proceed);

      return true;
    });
  }, [dirty]);

  /** Goes where the user was heading (or closes the page), past the guard. */
  const leave = () => {
    setLeaveTo(null);
    allowLeave.current = true;
    (leaveTo ?? onClose)();
    allowLeave.current = false;
  };

  const save = async () => {
    if (saving) return;

    if (sources.length === 0) {
      setLeaveTo(null);

      return setError(
        folders
          ? 'Add at least one folder or repository.'
          : 'Add at least one repository.',
      );
    }

    setError(null);
    setSaving(true);

    try {
      if (project) await host.updateWorkspace(project.id, input);
      else await host.createWorkspace(input);
      setInitial(input);
      leave();
    } catch (err) {
      setLeaveTo(null);
      setError(ipcErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (
      saving ||
      deleting ||
      !project ||
      !confirm(
        `Delete "${project.name}" and all of its threads? Nothing on disk is touched.`,
      )
    )
      return;
    setDeleting(true);

    try {
      await host.deleteWorkspace(project.id);
      allowLeave.current = true;
      onClose();
      allowLeave.current = false;
    } catch (err) {
      setDeleting(false);
      setError(ipcErrorMessage(err));
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void save();
  };

  if (!project) {
    if (onLaptop) return <NewWorkspacePage onClose={onClose} />;

    return (
      <Page wide onEscape={onClose}>
        <PageBody>
          <SettingsHeader
            title="New workspace"
            description={
              folders
                ? 'Boxy reads and changes files only inside the folders you add.'
                : 'Each thread clones these repositories into its own cloud sandbox.'
            }
          />
          <PageForm onSubmit={onSubmit}>
            <SettingsGroup>
              <SettingsGroupHead>
                <SettingsGroupTitle>Workspace</SettingsGroupTitle>
              </SettingsGroupHead>
              <SettingsCard>
                <SettingsRow
                  title="Name and icon"
                  description="Shown in the sidebar and the title bar."
                  controlClassName="max-md:w-full"
                >
                  <div className="flex max-w-full items-center gap-2 max-md:w-full">
                    <WorkspaceIconPicker value={icon} onChange={setIcon} />
                    <Input
                      id="project-name"
                      aria-label="Workspace name"
                      className="h-8 w-64 min-w-0 max-md:flex-1"
                      value={name}
                      onChange={e => setName(e.target.value)}
                      placeholder={
                        drafts[0]?.name ??
                        (pending ? draftName(pending) : 'My workspace')
                      }
                      autoFocus
                    />
                  </div>
                </SettingsRow>
              </SettingsCard>
            </SettingsGroup>

            <SettingsGroup>
              <SettingsGroupHead>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <SettingsGroupTitle>
                    {folders ? 'Folders' : 'Repositories'}{' '}
                    <SettingsCount>{drafts.length}</SettingsCount>
                  </SettingsGroupTitle>
                  <SettingsGroupHint>
                    {folders
                      ? 'Add one or more. Commands run in the first one.'
                      : 'Paste a git repository URL to clone into each sandbox.'}
                  </SettingsGroupHint>
                </div>
                {(drafts.length > 0 || folders) && (
                  <AddMenu onAdd={add} variant="outline" />
                )}
              </SettingsGroupHead>
              <FolderList
                drafts={drafts}
                firstFolder={firstFolder}
                folderCount={folderCount}
                onAdd={add}
                onPending={setPending}
                onRemove={draft =>
                  setDrafts(current => current.filter(x => x !== draft))
                }
              />
            </SettingsGroup>

            {draftDirs.length > 0 && (
              <WorkspaceMcpSection
                workspaceId="draft"
                workspaceDirs={draftDirs}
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
                onClick={onClose}
              >
                Cancel
              </Button>
              <Button type="submit" size="sm">
                Create workspace
              </Button>
            </PageActions>
          </PageForm>
        </PageBody>
      </Page>
    );
  }

  const current = PROJECT_TABS.find(t => t.id === tab) ?? PROJECT_TABS[0];

  return (
    <Page wide onEscape={onClose}>
      <PageBody key={tab}>
        <SettingsHeader title={current.label} description={current.blurb} />

        <PageForm onSubmit={onSubmit} inert={saving || deleting}>
          <SettingsGroup>
            <SettingsGroupHead>
              <SettingsGroupTitle>Workspace</SettingsGroupTitle>
            </SettingsGroupHead>
            <SettingsCard>
              <SettingsRow
                title="Name and icon"
                description="Shown in the sidebar and the title bar."
                controlClassName="max-md:w-full"
              >
                <div className="flex max-w-full items-center gap-2 max-md:w-full">
                  <WorkspaceIconPicker value={icon} onChange={setIcon} />
                  <Input
                    id="project-name"
                    aria-label="Workspace name"
                    className="h-8 w-64 min-w-0 max-md:flex-1"
                    value={name}
                    onChange={e => setName(e.target.value)}
                    placeholder={drafts[0]?.name ?? 'My workspace'}
                  />
                </div>
              </SettingsRow>
            </SettingsCard>
          </SettingsGroup>

          <SettingsGroup>
            <SettingsGroupHead>
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <SettingsGroupTitle>
                  {folders ? 'Folders' : 'Repositories'}{' '}
                  <SettingsCount>{drafts.length}</SettingsCount>
                </SettingsGroupTitle>
                <SettingsGroupHint>
                  {folders
                    ? 'Boxy reads and changes files only inside these. Commands run in the first one.'
                    : 'Each thread clones these into its own cloud sandbox.'}
                </SettingsGroupHint>
              </div>
              {(drafts.length > 0 || folders) && (
                <AddMenu onAdd={add} variant="outline" />
              )}
            </SettingsGroupHead>
            <FolderList
              drafts={drafts}
              firstFolder={firstFolder}
              folderCount={folderCount}
              onAdd={add}
              onRemove={draft =>
                setDrafts(current => current.filter(x => x !== draft))
              }
            />
          </SettingsGroup>

          <SettingsGroup>
            <SettingsGroupHead>
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <SettingsGroupTitle>Behaviour</SettingsGroupTitle>
                <SettingsGroupHint>
                  {hasGit
                    ? 'How threads in this workspace commit and remember.'
                    : 'How threads in this workspace use memory.'}
                </SettingsGroupHint>
              </div>
            </SettingsGroupHead>
            <SettingsCard>
              {hasGit && (
                <SettingsRow
                  title="Warn about files other threads changed"
                  description="Threads in the same checkout can touch the same files. Before committing, list them and ask whether to commit only this thread's edits, include everything, or leave them out."
                >
                  <Switch
                    aria-label="Warn about files other threads changed"
                    checked={warnShared}
                    onCheckedChange={setWarnShared}
                  />
                </SettingsRow>
              )}
              <SettingsRow
                title="Use long-term memory"
                description="Threads see what was remembered in earlier ones, and suggest new facts to keep. Off keeps this workspace's threads out of memory entirely."
              >
                <Switch
                  aria-label="Use long-term memory"
                  checked={memoryOn}
                  onCheckedChange={setMemoryOn}
                />
              </SettingsRow>
              {hasGit && onLaptop && (
                <SettingsRow
                  title="New worktrees go in"
                  description={
                    wtLocation?.kind === 'folder' ? (
                      <>
                        In{' '}
                        <span className="font-mono text-xs text-ink">
                          {tildify(wtLocation.path)}
                        </span>{' '}
                        ·{' '}
                        <button
                          type="button"
                          onClick={() => void chooseWtFolder()}
                          className="text-ink underline-offset-2 hover:underline"
                        >
                          Change
                        </button>
                        . Existing worktrees don't move.
                      </>
                    ) : (
                      "Where Boxy makes new worktrees. Existing ones don't move."
                    )
                  }
                >
                  <SettingsSelect
                    title="New worktrees go in"
                    aria-label="Where new worktrees go"
                    label={
                      wtPlaces.find(o => o.value === placeValue(wtLocation))!
                        .label
                    }
                    value={placeValue(wtLocation)}
                    onValueChange={v => {
                      if (v === 'choose') void chooseWtFolder();
                      else if (v === 'repo') setWtLocation({kind: 'repo'});
                      else if (v === 'appdata') setWtLocation(null);
                    }}
                    options={wtPlaces}
                  />
                </SettingsRow>
              )}
              {hasGit && (
                <SettingsRow
                  title="Copy into new worktrees"
                  description={
                    copied.length ? (
                      <>
                        New worktrees get{' '}
                        <span className="font-mono text-xs text-ink">
                          {copied.join(', ')}
                        </span>
                      </>
                    ) : (
                      'New worktrees get no copied files.'
                    )
                  }
                >
                  {copyMode !== 'default' && (
                    <Input
                      aria-label="This workspace's patterns"
                      className="h-8 w-48 font-mono text-xs max-md:w-full"
                      value={ownCopy}
                      placeholder={
                        copyMode === 'add' ? 'Nothing more' : 'Nothing'
                      }
                      spellCheck={false}
                      onChange={e => setOwnCopy(e.target.value)}
                    />
                  )}
                  <SettingsSelect
                    title="Copy into new worktrees"
                    aria-label="How this workspace uses the default"
                    label={COPY_MODES.find(m => m.value === copyMode)!.label}
                    value={copyMode}
                    onValueChange={v => setCopyMode(v as CopyMode)}
                    options={COPY_MODES}
                  />
                </SettingsRow>
              )}
            </SettingsCard>
          </SettingsGroup>

          <WorkspaceMcpSection
            workspaceId={project.id}
            workspaceDirs={dirsChanged ? draftDirs : undefined}
          />

          {!dirty && error && (
            <Alert variant="destructive">
              <CircleAlertIcon />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {dirty && (
            <UnsavedChanges
              error={error}
              confirming={!!leaveTo}
              busy={saving}
              onCancel={() => setLeaveTo(null)}
              onDiscard={() => {
                onReset();
                if (leaveTo) leave();
              }}
              onSave={() => void save()}
            />
          )}
        </PageForm>
        <DeleteProjectSection
          name={project.name}
          onDelete={() => void remove()}
        />
      </PageBody>
    </Page>
  );
}

function FolderList({
  drafts,
  firstFolder,
  folderCount,
  onAdd,
  onPending,
  onRemove,
}: {
  drafts: Draft[];
  firstFolder: Draft | undefined;
  folderCount: number;
  onAdd: (inputs: SourceInput[]) => void;
  onPending?: (input: SourceInput | null) => void;
  onRemove: (draft: Draft) => void;
}) {
  if (drafts.length === 0) {
    const folders = addableKinds().find(k => k.kind === 'folder')?.pick;

    if (!folders && serverFolders())
      return (
        <SettingsCard>
          <div className="flex flex-col gap-2 p-4">
            <p className="type-small text-muted-ink">
              No folders yet. Type a folder on the server, under{' '}
              <span className="font-mono text-xs text-ink">
                {serverFolders()}
              </span>
              , or add a repository with Add.
            </p>
            <RepoUrlForm
              kind="folder"
              onAdd={input => {
                onPending?.(null);
                onAdd([input]);
              }}
              onPending={onPending}
            />
          </div>
        </SettingsCard>
      );

    return (
      <SettingsCard>
        {folders ? (
          <button
            type="button"
            className="flex w-full items-center gap-3 px-4 py-3 text-left type-small text-muted-ink hover:text-ink"
            onClick={async () => onAdd(await folders())}
          >
            <FolderIcon size={14} />
            No folders yet. Choose one to get started.
          </button>
        ) : (
          <div className="flex flex-col gap-2 p-4">
            <p className="type-small text-muted-ink">
              Paste a git repository's URL. Threads clone it into their own
              cloud sandbox.
            </p>
            <RepoUrlForm
              onAdd={input => {
                onPending?.(null);
                onAdd([input]);
              }}
              onPending={onPending}
            />
          </div>
        )}
      </SettingsCard>
    );
  }

  return (
    <SettingsCard>
      {drafts.map(d => (
        <ItemRow key={keyOf(d.input)}>
          <ItemMain>
            <ItemIcon>
              <SourceIcon kind={d.input.kind} size={16} />
            </ItemIcon>
            <ItemText>
              <span className="flex min-w-0 items-center gap-2">
                <ItemName>{d.name}</ItemName>
                {d === firstFolder && folderCount > 1 && (
                  <span className="shrink-0 type-caption font-normal text-muted-ink">
                    default for commands
                  </span>
                )}
                {d.problem && (
                  <span
                    className="inline-flex shrink-0 items-center gap-1 type-caption font-medium text-error-ink"
                    title={d.problem}
                  >
                    <TriangleAlertIcon aria-hidden="true" className="size-3" />
                    unavailable
                  </span>
                )}
              </span>
              <ItemDetail title={sourceDetail(d.input)}>
                {sourceDetail(d.input)}
              </ItemDetail>
            </ItemText>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              title="Remove"
              onClick={() => onRemove(d)}
            >
              <XIcon size={13} />
            </Button>
          </ItemMain>
        </ItemRow>
      ))}
    </SettingsCard>
  );
}

function DeleteProjectSection({
  name,
  onDelete,
}: {
  name: string;
  onDelete: () => void;
}) {
  return (
    <SettingsGroup className="mt-4">
      <SettingsGroupHead>
        <SettingsGroupTitle>Danger zone</SettingsGroupTitle>
      </SettingsGroupHead>
      <SettingsCard>
        <SettingsRow
          title="Delete this workspace"
          description={`Removes "${name}" and all of its threads. Nothing on disk is touched.`}
        >
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="text-danger hover:bg-error-soft hover:text-danger"
            onClick={onDelete}
          >
            <TrashIcon size={13} /> Delete
          </Button>
        </SettingsRow>
      </SettingsCard>
    </SettingsGroup>
  );
}

function AddMenu({
  onAdd,
  className,
  variant = 'ghost',
}: {
  onAdd: (inputs: SourceInput[]) => void;
  className?: string;
  variant?: 'ghost' | 'outline';
}) {
  const wslDistros = useWslDistros();
  const kinds = addableKinds(wslDistros);
  const [typingUrl, setTypingUrl] = useState<'repo' | 'folder' | false>(false);
  if (kinds.length === 0) return null;

  const choose = async (k: (typeof kinds)[number]) => {
    if (k.pick) onAdd(await k.pick());
    else setTypingUrl(k.kind);
  };

  if (typingUrl)
    return (
      <RepoUrlForm
        kind={typingUrl}
        className={className}
        onAdd={input => {
          onAdd([input]);
          setTypingUrl(false);
        }}
        onCancel={() => setTypingUrl(false)}
      />
    );

  if (kinds.length === 1) {
    const only = kinds[0]!;

    return (
      <Button
        type="button"
        variant={variant}
        size="sm"
        className={cn(className)}
        onClick={() => void choose(only)}
      >
        <PlusIcon size={13} />
        Add {only.label.replace('…', '').toLowerCase()}
      </Button>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={className}
          />
        }
      >
        <PlusIcon size={13} />
        Add
        <ChevronDownIcon size={12} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {kinds.map(k => (
          <DropdownMenuItem
            key={k.key ?? k.kind}
            onClick={() => void choose(k)}
          >
            <SourceIcon kind={k.kind} size={13} />
            {k.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A one-line field for a git repository's URL; repos are cloned into cloud sandboxes, never onto this computer. */
function RepoUrlForm({
  kind = 'repo',
  onAdd,
  onCancel,
  onPending,
  className,
}: {
  /** `folder`: a path on a self-hosted server instead of a repository URL. */
  kind?: 'repo' | 'folder';
  onAdd: (input: SourceInput) => void;
  onCancel?: () => void;
  /** Told about every valid URL as it's typed, so the page can take it without Add being pressed. */
  onPending?: (input: SourceInput | null) => void;
  className?: string;
}) {
  const [url, setUrl] = useState('');
  const input = kind === 'folder' ? serverFolderInput(url) : repoInput(url);
  useEffect(() => onPending?.(input), [url]); // eslint-disable-line react-hooks/exhaustive-deps

  // Not a <form>: this sits inside the project page's own form.
  const submit = () => {
    if (!input) return;
    onAdd(input);
    setUrl('');
  };

  return (
    <div
      className={cn(
        'flex max-w-full grow flex-wrap items-center justify-end gap-2',
        className,
      )}
    >
      <Input
        autoFocus
        value={url}
        placeholder={
          kind === 'folder'
            ? (() => {
                const root = serverFolders() ?? '';
                const sep =
                  root.includes('\\') && !root.includes('/') ? '\\' : '/';

                return `${root.replace(/[\\/]+$/, '')}${sep}my-project`;
              })()
            : 'https://github.com/owner/repo'
        }
        aria-label={
          kind === 'folder' ? 'Folder on the server' : 'Repository URL'
        }
        className="h-8 min-w-0 flex-1 basis-56"
        onChange={e => setUrl(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') {
            e.preventDefault();
            submit();
          } else if (e.key === 'Escape' && onCancel) {
            e.preventDefault();
            onCancel();
          }
        }}
      />
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={!input}
        onClick={submit}
      >
        Add
      </Button>
      {onCancel && (
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      )}
    </div>
  );
}
