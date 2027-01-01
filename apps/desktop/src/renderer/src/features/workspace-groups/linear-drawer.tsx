import type {
  LinearIssue,
  WorkspaceGroup,
} from '@n8n-werk/protocol/host-api/types';
import {Box, Check, Link2, Search, Target, X} from 'lucide-react';
import {useState, type ReactNode} from 'react';

import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {Input} from '@/components/ui/input';
import {StatusIcon} from '@/features/issues/linear';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';

import {
  type InitiativeSource,
  type LinearData,
  type Link,
  type Source,
  useLinear,
} from './linear-data';
import {currentIssueId} from './linear-links';

const tabs = ['All', 'Initiatives', 'Projects', 'Tickets', 'Linked'] as const;
type Tab = (typeof tabs)[number];
interface Props {
  workspaceId: string;
  group: WorkspaceGroup;
  linked?: LinearData;
  initial: Tab;
  ask: (link: Link) => void;
  close: () => void;
}

function emptyResults(data: LinearData, tab: Tab) {
  const initiatives = data.initiatives ?? [];

  return (
    (tab !== 'All' && tab !== 'Initiatives' ? true : !initiatives.length) &&
    (tab !== 'All' && tab !== 'Projects' ? true : !data.projects.length) &&
    (tab !== 'All' && tab !== 'Tickets' ? true : !data.issues.length)
  );
}

function linkOf(
  item: InitiativeSource | Source | LinearIssue,
  kind: 'Initiatives' | 'Projects' | 'Tickets',
): Link {
  if (kind === 'Tickets' && 'title' in item)
    return {field: 'issueIds', id: item.id, label: item.id};
  if (kind === 'Initiatives' && 'name' in item)
    return {field: 'linearInitiativeIds', id: item.id, label: item.name};

  return {
    field: 'linearProjectIds',
    id: item.id,
    label: 'name' in item ? item.name : item.id,
  };
}

export function LinkDrawer({
  workspaceId,
  group,
  linked,
  initial,
  ask,
  close,
}: Props): ReactNode {
  const [tab, setTab] = useState<Tab>(initial);
  const [q, setQuery] = useState('');
  const [pending, setPending] = useState<Link[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const manage = tab === 'Linked';
  const {data, message} = useLinear(
    workspaceId,
    manage ? null : {query: q.trim()},
  );

  // Search gives a moved ticket's current ID, which is not the one stored.
  const direct = new Set(group.issueIds.map(id => currentIssueId(linked, id)));
  const linkedInitiativeIds = group.linearInitiativeIds ?? [];
  const has = (l: Link) =>
    (l.field === 'linearInitiativeIds'
      ? linkedInitiativeIds.includes(l.id)
      : group[l.field].includes(l.id)) ||
    (l.field === 'issueIds' && direct.has(l.id));

  const selected = pending.filter(l => !has(l));
  const initiatives = selected
    .filter(l => l.field === 'linearInitiativeIds')
    .map(l => l.id);

  const projects = selected
    .filter(l => l.field === 'linearProjectIds')
    .map(l => l.id);

  const issues = selected.filter(l => l.field === 'issueIds').map(l => l.id);
  const {data: preview, message: previewMessage} = useLinear(
    workspaceId,
    projects.length || initiatives.length
      ? {
          ...(projects.length && {linearProjectIds: projects}),
          ...(initiatives.length && {linearInitiativeIds: initiatives}),
        }
      : null,
    300,
  );

  const existing = new Set(linked?.issues.map(i => i.id));
  const added = new Set(
    [...issues, ...(preview?.issues.map(i => i.id) ?? [])].filter(
      id => !existing.has(id),
    ),
  );

  const known =
    linked ||
    (!group.issueIds.length &&
      !group.linearProjectIds.length &&
      !linkedInitiativeIds.length);

  const current: Link[] = [
    ...linkedInitiativeIds.map(id => ({
      field: 'linearInitiativeIds' as const,
      id,
      label: linked?.initiatives?.find(i => i.id === id)?.name ?? id,
    })),
    ...group.linearProjectIds.map(id => ({
      field: 'linearProjectIds' as const,
      id,
      label: linked?.projects.find(p => p.id === id)?.name ?? id,
    })),
    ...group.issueIds.map(id => ({
      field: 'issueIds' as const,
      id,
      label:
        linked?.issues.find(t => t.id === currentIssueId(linked, id))?.title ??
        id,
    })),
  ];

  const matches = current.filter(l =>
    (l.label + ' ' + l.id).toLowerCase().includes(q.trim().toLowerCase()),
  );

  function toggle(link: Link) {
    setPending(prev =>
      prev.some(l => l.id === link.id && l.field === link.field)
        ? prev.filter(l => l.id !== link.id || l.field !== link.field)
        : [...prev, link],
    );
  }

  async function save() {
    setSaving(true);
    setError('');

    try {
      await host.saveWorkspaceGroup(workspaceId, {
        ...group,
        issueIds: [...group.issueIds, ...issues],
        linearProjectIds: [...group.linearProjectIds, ...projects],
        ...(initiatives.length || linkedInitiativeIds.length
          ? {linearInitiativeIds: [...linkedInitiativeIds, ...initiatives]}
          : {}),
      });

      close();
    } catch (err) {
      setError(ipcErrorMessage(err));
      setSaving(false);
    }
  }

  function renderOption(
    item: InitiativeSource | Source | LinearIssue,
    kind: 'Initiatives' | 'Projects' | 'Tickets',
  ) {
    const l = linkOf(item, kind);
    const already = has(l);
    const checked = selected.some(x => x.id === l.id && x.field === l.field);
    const viaProject =
      kind === 'Tickets' &&
      linked?.projects.find(p => p.issueIds?.includes(l.id));

    const viaInitiative =
      kind === 'Projects' &&
      linked?.initiatives?.find(i => i.projectIds?.includes(l.id));

    const via = viaProject || viaInitiative;

    return (
      <label
        key={l.field + ':' + l.id}
        className="flex cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2.5 hover:bg-floor-hover has-checked:bg-selected has-disabled:cursor-default has-disabled:opacity-60"
      >
        {kind === 'Tickets' && 'title' in item ? (
          <>
            <StatusIcon status={item.status} size={14} />
            <span className="shrink-0 font-mono text-[11px] text-muted-ink">
              {l.id}
            </span>
          </>
        ) : kind === 'Initiatives' ? (
          <InitiativeMark id={item.id} />
        ) : (
          <ProjectMark id={item.id} />
        )}
        <span className="min-w-0 flex-1">
          <span className="block font-medium wrap-anywhere">
            {'title' in item ? item.title : item.name}
          </span>
          {'name' in item && item.summary && (
            <span className="line-clamp-2 type-caption text-muted-ink">
              {item.summary}
            </span>
          )}
          {via && (
            <span className="type-caption text-muted-ink">
              Via {via.name}
              {!already && ' · Select to also link directly'}
            </span>
          )}
        </span>
        {already ? (
          <span className="type-caption text-muted-ink">Linked</span>
        ) : (
          <input
            type="checkbox"
            checked={checked}
            disabled={saving}
            onChange={() => toggle(l)}
          />
        )}
      </label>
    );
  }

  return (
    <Dialog
      open
      onOpenChange={v => {
        if (!v && !saving) close();
      }}
    >
      <DialogContent
        flush
        className="top-0 right-0 left-auto flex h-dvh max-h-dvh w-full max-w-full translate-x-0 translate-y-0 flex-col rounded-none sm:max-w-[485px] wco:top-10 wco:h-[calc(100dvh-2.5rem)] wco:max-h-[calc(100dvh-2.5rem)]"
        overlayClassName="bg-overlay"
      >
        <DialogHeader className="p-6 pb-4">
          <DialogTitle className="flex items-center gap-2">
            <Link2 size={17} />
            Manage Linear links
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-3 px-6 pb-3">
          <div className="relative">
            <Search
              className="absolute left-3 top-3 text-muted-ink"
              size={16}
            />
            <Input
              autoFocus
              type="search"
              aria-label="Search Linear"
              maxLength={200}
              className="h-10 pl-9"
              placeholder="Search initiatives, projects, ticket titles or IDs…"
              value={q}
              onChange={e => setQuery(e.target.value)}
            />
          </div>
          <div className="flex flex-wrap gap-1">
            {tabs.map(t => (
              <Button
                key={t}
                aria-pressed={t === tab}
                variant={t === tab ? 'secondary' : 'ghost'}
                size="sm"
                onClick={() => setTab(t)}
              >
                {t}
                {t === 'Linked' && ' ' + current.length}
              </Button>
            ))}
          </div>
          {selected.length > 0 && (
            <div className="flex max-h-20 flex-wrap gap-1 overflow-auto">
              {selected.map(l => (
                <button
                  key={l.field + ':' + l.id}
                  aria-label={'Remove ' + l.label + ' from selection'}
                  disabled={saving}
                  className="inline-flex items-center gap-1 rounded-md border border-hairline px-2 py-1 text-xs"
                  onClick={() => toggle(l)}
                >
                  {l.label}
                  <X size={12} />
                </button>
              ))}
            </div>
          )}
        </div>
        <div key={tab + q} className="min-h-0 flex-1 overflow-y-auto px-6 pb-3">
          {message}
          {manage &&
            matches.map(l => (
              <div
                key={l.field + ':' + l.id}
                className="flex items-center gap-3 border-b border-hairline-soft py-3"
              >
                {l.field === 'linearInitiativeIds' ? (
                  <InitiativeMark id={l.id} />
                ) : l.field === 'linearProjectIds' ? (
                  <ProjectMark id={l.id} />
                ) : (
                  <span className="type-caption text-muted-ink">{l.id}</span>
                )}
                <span className="min-w-0 flex-1 truncate">{l.label}</span>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={saving}
                  onClick={() =>
                    ask({...l, label: l.field === 'issueIds' ? l.id : l.label})
                  }
                >
                  {l.field === 'issueIds' ? 'Unlink' : 'Disconnect'}
                </Button>
              </div>
            ))}
          {data &&
            (['Initiatives', 'Projects', 'Tickets'] as const).map(k => {
              if (tab !== 'All' && tab !== k) return null;
              const items =
                k === 'Initiatives'
                  ? (data.initiatives ?? [])
                  : k === 'Projects'
                    ? data.projects
                    : data.issues;

              return (
                items.length > 0 && (
                  <section key={k} className="mb-3">
                    <h4 className="px-2 py-1 type-caption text-muted-ink">
                      {k}
                    </h4>
                    {items.map(item => renderOption(item, k))}
                  </section>
                )
              );
            })}
          {((manage && !matches.length) ||
            (data && emptyResults(data, tab))) && (
            <p className="py-6 text-center text-muted-ink">No matches.</p>
          )}
        </div>
        <div className="space-y-2 border-t border-hairline-soft p-5">
          {error && (
            <p role="alert" className="text-danger">
              {error}
            </p>
          )}
          {previewMessage}
          <div className="flex items-center gap-2">
            <span className="flex-1 type-caption text-muted-ink">
              {selected.length > 0 &&
                known &&
                ((!projects.length && !initiatives.length) || preview) &&
                added.size +
                  ' new ticket' +
                  (added.size === 1 ? '' : 's') +
                  ' · '}
              No worktrees created.
            </span>
            <Button variant="ghost" size="sm" disabled={saving} onClick={close}>
              Cancel
            </Button>
            <Button
              disabled={!selected.length || saving}
              size="sm"
              onClick={() => void save()}
            >
              <Check />
              Link selected{selected.length > 0 && ' (' + selected.length + ')'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

const MARK_COLORS = [
  'text-success-ink',
  'text-warning-ink',
  'text-attention-ink',
  'text-unread',
  'text-muted-ink',
];

function markTone(id: string): string {
  const hash = Array.from(id).reduce((n, c) => n + c.charCodeAt(0), 0);

  return MARK_COLORS[hash % MARK_COLORS.length]!;
}

export function ProjectMark({id}: {id: string}): ReactNode {
  return <Box size={16} className={markTone(id)} />;
}

export function InitiativeMark({id}: {id: string}): ReactNode {
  return <Target size={16} className={markTone(id)} />;
}
