import {APPROVAL_POLICIES, NETWORK_ACCESS} from '@n8n-werk/protocol';
import type {
  BundleRuntime,
  ImportedFrom,
} from '@n8n-werk/protocol/host-api/thread-bundle';
import type {AppSettings} from '@n8n-werk/protocol/host-api/types';

import {capitalize, formatTokens} from '@/lib/model-format';

export function importedSourceLabel(imported?: ImportedFrom): string | null {
  if (!imported) return null;
  const {source} = imported;
  if (!source) return 'Imported';
  if (source.kind === 'conveyor') return 'Conveyor session';

  return source.agent === 'claude' ? 'Claude Code' : 'Codex';
}

export interface SettingDiff {
  name: string;
  theirs: string;
  ours: string;
  same: boolean;
}

const effortLabel = (e: string | null | undefined) =>
  e ? capitalize(e) : 'None';

/**
 * Their settings at export next to ours now, for the settings that change what the agent does. `modelId` is the model
 * the imported thread runs on here.
 */
export function compareSettings(
  theirs: BundleRuntime,
  settings: AppSettings,
  modelId: string | null | undefined,
): SettingDiff[] {
  const model = settings.models.find(m => m.id === modelId);
  const rows: Omit<SettingDiff, 'same'>[] = [
    {name: 'Model', theirs: theirs.model.name, ours: model?.name ?? 'None'},
    {
      name: 'Effort',
      theirs: effortLabel(theirs.effort),
      ours: effortLabel(model?.effort),
    },
    {
      name: 'Approvals',
      theirs: APPROVAL_POLICIES[theirs.policy].label,
      ours: APPROVAL_POLICIES[settings.policy].label,
    },
    {
      name: 'Network',
      theirs: NETWORK_ACCESS[theirs.network].label,
      ours: NETWORK_ACCESS[settings.network].label,
    },
  ];

  return rows.map(r => ({...r, same: r.theirs === r.ours}));
}

/** "macOS · n8n Werk 0.1.4", from what the exporting app recorded. */
export function exporterApp(app: {version: string; os: string}): string {
  const os =
    {darwin: 'macOS', win32: 'Windows', linux: 'Linux'}[app.os] ?? app.os;

  return `Boxy ${app.version} on ${os}`;
}

interface Repo {
  folder: string;
  branch: string | null;
  commit: string | null;
  remote?: string | null;
}

/** "n8n-io/n8n" from "github.com/n8n-io/n8n", keeping the full string when it isn't a host/owner/repo path. */
export function repoName(remote: string): string {
  const [host, ...rest] = remote.split('/').filter(Boolean);

  return host?.includes('.') && rest.length >= 2 ? rest.join('/') : remote;
}

/** "n8n-io/n8n · webhook-retries @ 9b0e771": where a repo's checkout stood at export, when the export knows. */
export function repoAt(repo: Repo): string | null {
  const at = [repo.branch, repo.commit?.slice(0, 7)]
    .filter(Boolean)
    .join(' @ ');

  const name = repo.remote ? repoName(repo.remote) : null;

  return [name, at].filter(Boolean).join(' · ') || null;
}

/** "n8n-io/n8n on webhook-retries @ 9b0e771", or "relay on webhook-retries @ 9b0e771" without a remote. */
export function repoLine(repo: Repo): string | null {
  const at = [repo.branch, repo.commit?.slice(0, 7)]
    .filter(Boolean)
    .join(' @ ');

  const name = repo.remote
    ? repoName(repo.remote)
    : repo.folder
        .split(/[\\/]+/)
        .filter(Boolean)
        .at(-1) || repo.folder;

  if (at) return `${name} on ${at}`;

  return repo.remote ? name : null;
}

export function windowLine(runtime: BundleRuntime): string {
  return `${runtime.model.name}, ${formatTokens(runtime.contextWindow.effective)} window`;
}
