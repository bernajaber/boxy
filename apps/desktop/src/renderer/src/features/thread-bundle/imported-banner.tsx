import type {ImportedFrom} from '@n8n-werk/protocol/host-api/thread-bundle';
import type {AppSettings} from '@n8n-werk/protocol/host-api/types';
import {
  CheckIcon,
  CopyIcon,
  FileInputIcon,
  FolderOpenIcon,
  XIcon,
} from 'lucide-react';
import {Fragment, useState} from 'react';

import {TAB_ACTION, TAB_ACTION_OUTLINE} from '@/components/composer-tab';
import {local as localApi} from '@/lib/host';
import {relativeTime} from '@/lib/relative-time';
import {cn} from '@/lib/utils';

import {
  compareSettings,
  exporterApp,
  importedSourceLabel,
  repoLine,
  windowLine,
} from './compare';
import {NoteQuote} from './parts';

const hiddenKey = (threadId: string) => `imported-banner-hidden:${threadId}`;

/**
 * Tops an imported thread: where it came from (another Loop export or an external coding agent session), the
 * exporter's note, and their settings next to the ones new turns run with here. Hiding it is remembered per thread.
 */
export function ImportedBanner({
  threadId,
  imported,
  settings,
  modelId,
}: {
  threadId: string;
  imported: ImportedFrom;
  settings: AppSettings | null | undefined;
  modelId: string | null | undefined;
}) {
  const [hidden, setHidden] = useState(
    () => localStorage.getItem(hiddenKey(threadId)) === '1',
  );

  const [copiedId, setCopiedId] = useState(false);

  if (hidden) return null;

  const hide = () => {
    localStorage.setItem(hiddenKey(threadId), '1');
    setHidden(true);
  };

  const ago = relativeTime(imported.exportedAt);
  const agoLabel = ago === 'now' ? 'just now' : `${ago} ago`;
  const source = imported.source;

  if (source?.kind === 'agent-session') {
    const agentName = importedSourceLabel(imported);
    const shortId = source.sessionId.slice(0, 8);
    const firstRepo = imported.repos[0];
    const repoLabel = firstRepo
      ? (repoLine(firstRepo) ?? firstRepo.branch ?? null)
      : null;

    const canReveal = Boolean(source.filePath && localApi());

    return (
      <div
        data-imported-banner
        className="overflow-hidden rounded-[16px] border border-hairline bg-surface-card"
      >
        <div className="flex items-center gap-2 px-3.5 py-2 text-[12px]">
          <FileInputIcon size={13} className="shrink-0 text-muted-soft" />
          <span className="truncate font-medium text-ink">
            Imported from {agentName}
          </span>
          <span className="shrink-0 text-muted-soft tabular-nums">
            · {imported.turns === 1 ? '1 turn' : `${imported.turns} turns`}
          </span>
          <button
            type="button"
            title={`Copy session ID ${source.sessionId}`}
            onClick={() => {
              void navigator.clipboard.writeText(source.sessionId);
              setCopiedId(true);
              window.setTimeout(() => setCopiedId(false), 1200);
            }}
            className="ml-auto inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-(--radius-xs) border border-hairline-soft bg-surface px-1.5 py-[1px] font-mono text-[10.5px] text-muted-ink transition-colors hover:border-hairline hover:text-ink"
          >
            {copiedId ? (
              <CheckIcon size={10} className="text-diff-insert-ink" />
            ) : (
              <CopyIcon size={10} className="opacity-70" />
            )}
            <span>{copiedId ? 'Copied' : shortId}</span>
          </button>
          <button
            type="button"
            aria-label="Hide"
            onClick={hide}
            className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-(--radius-xs) text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
          >
            <XIcon size={12} />
          </button>
        </div>

        <div className="px-1.5 pb-1.5">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-hairline-soft bg-surface px-3.5 py-2.5">
            <div className="min-w-0 space-y-0.5">
              <p className="text-[12.5px] leading-snug text-ink">
                The first{' '}
                {imported.turns === 1 ? 'turn' : `${imported.turns} turns`} ran
                in {agentName}. New turns continue here in Boxy.
              </p>
              <p className="text-[11.5px] text-muted-soft">
                {[repoLabel, agoLabel].filter(Boolean).join(' · ')}
              </p>
            </div>
            {canReveal && source.filePath && (
              <button
                type="button"
                onClick={() => {
                  if (source.filePath)
                    void localApi()?.revealAgentSessionFile(source.filePath);
                }}
                className={cn(
                  TAB_ACTION,
                  TAB_ACTION_OUTLINE,
                  'shrink-0 gap-1.5',
                )}
              >
                <FolderOpenIcon size={12} />
                <span>Reveal source</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const {runtime} = imported;
  const conveyor = source?.kind === 'conveyor';
  const facts = [
    !conveyor && exporterApp(imported.app),
    ...imported.repos.map(repoLine).filter(Boolean),
    runtime && windowLine(runtime),
  ].filter(Boolean);

  const diffs =
    runtime && settings && compareSettings(runtime, settings, modelId);

  return (
    <div
      data-imported-banner
      className="overflow-hidden rounded-[16px] border border-hairline bg-surface-card"
    >
      <div className="flex items-center gap-2 px-3.5 py-2 text-[12px]">
        <FileInputIcon size={13} className="shrink-0 text-muted-soft" />
        <span className="truncate font-medium text-ink">
          {conveyor ? importedSourceLabel(imported) : 'Imported thread'}
        </span>
        <span className="shrink-0 text-muted-soft">· exported {agoLabel}</span>
        <button
          type="button"
          aria-label="Hide"
          onClick={hide}
          className="ml-auto flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-(--radius-xs) text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
        >
          <XIcon size={12} />
        </button>
      </div>

      <div className="px-1.5 pb-1.5">
        <div className="grid gap-2.5 rounded-[12px] border border-hairline-soft bg-surface px-3.5 py-2.5 type-small">
          {facts.length > 0 && (
            <div className="type-caption text-muted-soft">
              {facts.join(' · ')}
            </div>
          )}
          {imported.note && <NoteQuote note={imported.note} />}
          {diffs && (
            <div className="grid grid-cols-[90px_1fr_1fr] gap-x-3 gap-y-0.5 type-caption">
              <span />
              <span className="text-muted-soft">
                {conveyor ? 'Conveyor' : 'Theirs'}
              </span>
              <span className="text-muted-soft">New turns here</span>
              {diffs.map(d => (
                <Fragment key={d.name}>
                  <span className="text-muted-ink">{d.name}</span>
                  <span className="text-ink">{d.theirs}</span>
                  <span
                    className={cn(d.same ? 'text-ink' : 'text-attention-ink')}
                  >
                    {d.ours}
                  </span>
                </Fragment>
              ))}
            </div>
          )}
          <div className="type-caption text-muted-soft">
            The first{' '}
            {imported.turns === 1 ? 'turn' : `${imported.turns} turns`} ran{' '}
            {conveyor ? 'in Conveyor' : 'on their computer'}
            {imported.noContext
              ? '.'
              : '; the Context page shows them as they were sent.'}
          </div>
        </div>
      </div>
    </div>
  );
}
