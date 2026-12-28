import type {
  ImportApp,
  ImportAppId,
  ImportItem,
  ImportResult,
  ImportScan,
  ImportSelection,
} from '@n8n-werk/protocol/host-api/imports';

export type ImportKind = 'connections' | 'projects' | 'skills';

/** The kinds of thing an import brings over, in the order shown. MCP servers are "connections" to the user. */
export const IMPORT_KINDS: {id: ImportKind; one: string; many: string}[] = [
  {id: 'connections', one: 'connection', many: 'connections'},
  {id: 'projects', one: 'workspace', many: 'workspaces'},
  {id: 'skills', one: 'skill', many: 'skills'},
];

/** What the user has chosen on the import step: which apps, which kinds, and the items left out of each. */
export interface ImportChoices {
  apps: ReadonlySet<ImportAppId>;
  kinds: Record<ImportKind, boolean>;
  /** Ids of the items switched off, by kind. */
  skipped: Record<ImportKind, ReadonlySet<string>>;
}

/** The apps a scan found something in, new or already here. */
export function appsWithItems(scan: ImportScan): Set<ImportAppId> {
  return new Set(
    IMPORT_KINDS.flatMap(k => scan[k.id].flatMap(item => item.from)),
  );
}

/** The apps with something n8n Werk doesn't have yet: the ones that can be picked. */
export function appsWithNewItems(scan: ImportScan): Set<ImportAppId> {
  return new Set(
    IMPORT_KINDS.flatMap(k => newItems(scan[k.id]).flatMap(item => item.from)),
  );
}

/** The apps to list: ones with items, and ones whose data couldn't be read, so they don't just go missing. */
export function detectedApps(scan: ImportScan): ImportApp[] {
  const useful = appsWithItems(scan);

  return scan.apps.filter(app => useful.has(app.id) || app.unreadable);
}

/** Nothing chosen yet: no apps picked, with all kinds ready once an app is selected. */
export function emptyChoices(): ImportChoices {
  return {
    apps: new Set(),
    kinds: {connections: true, projects: true, skills: true},
    skipped: {connections: new Set(), projects: new Set(), skills: new Set()},
  };
}

/** Maximum workspaces pre-selected automatically when toggling apps; the rest stay unchecked until picked. */
const DEFAULT_PROJECT_LIMIT = 5;

/**
 * Computes the skipped project ids when the chosen apps change: preserves explicit user choices in
 * `explicitProjects` and applies the remaining `limit` allowance to newly exposed, unreviewed projects.
 */
export function nextSkippedProjects(
  scan: ImportScan,
  apps: ReadonlySet<ImportAppId>,
  previousSkipped: ReadonlySet<string>,
  explicitProjects: ReadonlySet<string>,
  limit = DEFAULT_PROJECT_LIMIT,
): Set<string> {
  const fresh = newItems(shownItems(scan, 'projects', apps));
  const next = new Set<string>();

  for (const id of previousSkipped) {
    if (explicitProjects.has(id)) next.add(id);
  }

  let selectedCount = 0;

  for (const item of fresh) {
    if (explicitProjects.has(item.id) && !next.has(item.id)) {
      selectedCount += 1;
    }
  }

  for (const item of fresh) {
    if (explicitProjects.has(item.id)) continue;

    if (selectedCount < limit) {
      selectedCount += 1;
    } else {
      next.add(item.id);
    }
  }

  return next;
}

/** Short relative activity label ("today", "3d ago", "4mo ago") for the project picker. */
export function formatRelativeActivity(
  timestampMs: number | undefined,
  now = Date.now(),
): string | undefined {
  if (timestampMs === undefined || !Number.isFinite(timestampMs))
    return undefined;

  const days = Math.max(
    0,
    Math.floor((now - timestampMs) / (24 * 60 * 60 * 1000)),
  );

  if (days === 0) return 'today';
  if (days < 30) return `${days}d ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;

  return `${Math.floor(days / 365)}y ago`;
}

/** A kind's items found in at least one of the chosen apps: the new ones, then the ones n8n Werk already has. */
export function shownItems(
  scan: ImportScan,
  kind: ImportKind,
  apps: ReadonlySet<ImportAppId>,
): ImportItem[] {
  const items = scan[kind].filter(item => item.from.some(app => apps.has(app)));

  return [...newItems(items), ...items.filter(item => item.existing)];
}

/** The items that can be imported: what n8n Werk already has is shown, never brought over again. */
export function newItems(items: readonly ImportItem[]): ImportItem[] {
  return items.filter(item => !item.existing);
}

/** Whether a scan found anything n8n Werk doesn't have yet. */
export function hasNewItems(scan: ImportScan): boolean {
  return IMPORT_KINDS.some(k => newItems(scan[k.id]).length > 0);
}

/** The shown items of a kind that are new and switched on. */
export function chosenItems(
  scan: ImportScan,
  kind: ImportKind,
  choices: ImportChoices,
): ImportItem[] {
  return newItems(shownItems(scan, kind, choices.apps)).filter(
    item => !choices.skipped[kind].has(item.id),
  );
}

/** What to ask the host for: the chosen items of every kind that is on. */
export function toSelection(
  scan: ImportScan,
  choices: ImportChoices,
): ImportSelection {
  const ids = (kind: ImportKind) =>
    choices.kinds[kind] ? chosenItems(scan, kind, choices).map(i => i.id) : [];

  return {
    connections: ids('connections'),
    projects: ids('projects'),
    skills: ids('skills'),
  };
}

const counted = (n: number, kind: ImportKind) => {
  const {one, many} = IMPORT_KINDS.find(k => k.id === kind)!;

  return `${n} ${n === 1 ? one : many}`;
};

/**
 * Short per-app breakdown of new items ("2 connections · 4 workspaces · 1 skill"), or "Already in n8n Werk", and
 * what of it couldn't be read.
 */
export function appBreakdown(scan: ImportScan, id: ImportAppId): string {
  const parts = IMPORT_KINDS.map(k => ({
    kind: k.id,
    count: scan[k.id].filter(i => !i.existing && i.from.includes(id)).length,
  }))
    .filter(p => p.count > 0)
    .map(p => counted(p.count, p.kind));

  const unreadable = scan.apps.find(app => app.id === id)?.unreadable;
  if (unreadable && !appsWithItems(scan).has(id))
    return unreadable === 'settings'
      ? "Couldn't read its settings file. Check it for mistakes"
      : "Couldn't read its data";
  if (parts.length === 0) parts.push('Already in Boxy');
  if (unreadable === 'settings')
    parts.push('check its settings file for mistakes');
  else if (unreadable) parts.push("some data couldn't be read");

  return parts.join(' · ');
}

/**
 * The parent folders that tell workspaces of the same name apart ("client-a" for `client-a/web`), by id: as few as it
 * takes, and none for a name that's the only one.
 */
export function folderHints(items: readonly ImportItem[]): Map<string, string> {
  const hints = new Map<string, string>();
  const byName = new Map<string, ImportItem[]>();

  for (const item of items) {
    const name = item.name.toLowerCase();
    byName.set(name, [...(byName.get(name) ?? []), item]);
  }

  for (const group of byName.values()) {
    if (group.length < 2) continue;

    const parents = group.map(item =>
      (item.path ?? '').split(/[\\/]/).filter(Boolean).slice(0, -1),
    );

    const deepest = Math.max(...parents.map(p => p.length));
    let labels: string[] = [];

    for (let depth = 1; depth <= deepest; depth++) {
      labels = parents.map(p => p.slice(-depth).join('/'));
      if (new Set(labels).size === group.length) break;
    }

    group.forEach((item, i) => {
      if (labels[i]) hints.set(item.id, labels[i]);
    });
  }

  return hints;
}

/** "linear, notion, slack and 10 more": a few names so the list is recognizable. */
export function namesPreview(names: readonly string[], show = 3): string {
  if (names.length === 0) return 'None selected';
  const shown = names.slice(0, show).join(', ');

  return names.length > show
    ? `${shown} and ${names.length - show} more`
    : shown;
}

/** A kind's line under its title: the chosen names, and how many more n8n Werk already has. */
export function kindPreview(
  chosen: readonly string[],
  fresh: number,
  existing: number,
): string {
  if (fresh === 0) return 'Already in Boxy';
  const names = namesPreview(chosen);

  return existing > 0 ? `${names} · ${existing} already added` : names;
}

/** "Imported 13 connections, 11 projects and 1 skill.", or undefined when nothing was. */
function importSummary(result: ImportResult): string | undefined {
  const parts = IMPORT_KINDS.filter(k => result[k.id] > 0).map(k =>
    counted(result[k.id], k.id),
  );

  if (parts.length === 0) return undefined;

  const list =
    parts.length === 1
      ? parts[0]
      : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;

  return `Imported ${list}.`;
}

/** Failed items named in full in the notice; the rest are counted. */
const SHOWN_PROBLEMS = 3;

/** What to tell the user once an import is done, all in one notice; undefined when there was nothing to do. */
export function importNotice(
  result: ImportResult,
): {tone: 'done' | 'warning'; title: string; lines: string[]} | undefined {
  const {problems, signIns} = result;
  const summary = importSummary(result);
  if (!summary && problems.length === 0) return undefined;

  const lines = problems
    .slice(0, SHOWN_PROBLEMS)
    .map(p => `Couldn't import ${p.name}: ${p.reason}.`);

  if (problems.length > SHOWN_PROBLEMS)
    lines.push(
      `${problems.length - SHOWN_PROBLEMS} more couldn't be imported.`,
    );
  if (signIns > 0)
    lines.push(
      `${counted(signIns, 'connections')} may ask you to sign in on first use.`,
    );

  return {
    tone: problems.length > 0 ? 'warning' : 'done',
    title: summary ?? 'Nothing was imported',
    lines,
  };
}
