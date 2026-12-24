import type {
  AgentSession,
  AgentSessionAgent,
  AgentSessionTranscriptEntry,
} from '@n8n-werk/protocol/host-api/agent-sessions';
import {
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  FolderIcon,
  FolderOpenIcon,
  Loader2Icon,
  MessageSquarePlusIcon,
  PlayIcon,
  WrenchIcon,
} from 'lucide-react';
import {type ReactElement, useEffect, useState} from 'react';

import {Markdown} from '@/components/markdown';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {local as localApi} from '@/lib/host';
import {relativeTime} from '@/lib/relative-time';
import {cn} from '@/lib/utils';

import {shortCwd} from './agent-sessions-pure';
import {resumeCommand} from './resume-command';

const AGENT_LABEL: Record<AgentSessionAgent, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
};

type TranscriptItem =
  | {kind: 'message'; role: 'user' | 'assistant'; text: string}
  | {kind: 'tools'; tools: string[]};

/** Collapse consecutive tool entries into a single compact row so long tool runs don't drown out the conversation. */
function groupTranscriptEntries(
  entries: AgentSessionTranscriptEntry[],
): TranscriptItem[] {
  const items: TranscriptItem[] = [];

  for (const entry of entries) {
    if (entry.role === 'tool') {
      const prev = items.at(-1);

      if (prev?.kind === 'tools') {
        prev.tools.push(entry.text);
      } else {
        items.push({kind: 'tools', tools: [entry.text]});
      }
    } else {
      items.push({kind: 'message', role: entry.role, text: entry.text});
    }
  }

  return items;
}

/** Collapsible group of tool calls matching Loop's inline transcript step rows. */
function ToolRunGroup({tools}: {tools: string[]}) {
  const [expanded, setExpanded] = useState(false);
  const label =
    tools.length === 1
      ? tools[0]
      : `Used ${tools.length} tools · ${tools.slice(0, 2).join(', ')}${tools.length > 2 ? `, +${tools.length - 2}` : ''}`;

  return (
    <div className="min-w-0">
      <button
        type="button"
        onClick={() => setExpanded(v => !v)}
        aria-expanded={expanded}
        className="group/tools inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-(--radius-xs) py-0.5 text-left text-[12px] text-muted-soft transition-colors hover:text-ink"
      >
        <ChevronRightIcon
          size={12}
          className={cn(
            'shrink-0 text-muted-soft/80 transition-transform duration-150',
            expanded && 'rotate-90',
          )}
        />
        <WrenchIcon size={11.5} className="shrink-0 opacity-70" />
        <span className="truncate">{label}</span>
      </button>
      {expanded && (
        <div className="mt-1.5 ml-[18px] flex flex-wrap gap-1 border-l border-hairline-soft pl-2.5">
          {tools.map((tool, j) => (
            <span
              key={j}
              className="rounded-(--radius-xs) border border-hairline-soft bg-surface-card px-1.5 py-[1px] font-mono text-[10.5px] text-muted-ink"
            >
              {tool}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** Shows an ADE session's conversation: user prompts, assistant replies, and collapsible tool runs, with actions to continue in Loop, resume, or inspect. */
export function SessionTranscriptDialog({
  session,
  importing = false,
  onClose,
  onRun,
  onImport,
}: {
  session: AgentSession | null;
  importing?: boolean;
  onClose: () => void;
  onRun?: (command: string) => void;
  onImport?: (session: AgentSession) => void;
}): ReactElement {
  const [loaded, setLoaded] = useState<{
    filePath: string | null;
    entries: AgentSessionTranscriptEntry[];
    truncated: boolean;
    error: string | null;
  }>({filePath: null, entries: [], truncated: false, error: null});

  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!session) return undefined;
    const api = localApi();
    if (!api) return undefined;

    let cancelled = false;
    api
      .readAgentSessionTranscript(session.filePath, session.agent)
      .then(transcript => {
        if (!cancelled)
          setLoaded({
            filePath: session.filePath,
            entries: transcript.entries,
            truncated: transcript.truncated,
            error: null,
          });
      })
      .catch(err => {
        if (!cancelled)
          setLoaded({
            filePath: session.filePath,
            entries: [],
            truncated: false,
            error: err instanceof Error ? err.message : String(err),
          });
      });

    return () => {
      cancelled = true;
    };
  }, [session]);

  const matches = Boolean(session && loaded.filePath === session.filePath);
  const entries = matches ? loaded.entries : [];
  const truncated = matches ? loaded.truncated : false;
  const error = matches ? loaded.error : null;
  const loading = Boolean(session && localApi() && !matches);

  const command = session && onRun ? resumeCommand(session) : null;
  const cwd = session ? shortCwd(session.cwd) : null;
  const items = groupTranscriptEntries(entries);
  const turnCount = entries.filter(e => e.role === 'user').length;
  const shortId = session?.id.slice(0, 8) ?? '';
  const ago = session
    ? relativeTime(new Date(session.updatedAt).getTime())
    : '';

  return (
    <Dialog open={session !== null} onOpenChange={open => !open && onClose()}>
      <DialogContent
        flush
        initialFocus={false}
        overlayClassName="bg-black/45 backdrop-blur-[2px]"
        className="flex max-h-[82vh] flex-col overflow-hidden rounded-[16px] sm:max-w-[660px]"
      >
        <DialogHeader className="shrink-0 gap-2 border-b border-hairline-soft bg-surface-card px-5 pt-4 pb-3.5 pr-12">
          {session && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-soft">
              <span className="inline-flex items-center rounded-(--radius-xs) border border-hairline-soft bg-surface px-1.5 py-[1px] text-[10.5px] font-medium text-ink">
                {AGENT_LABEL[session.agent]}
              </span>
              <button
                type="button"
                title={`Copy session ID ${session.id}`}
                onClick={() => {
                  void navigator.clipboard.writeText(session.id);
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1200);
                }}
                className="inline-flex cursor-pointer items-center gap-1 rounded-(--radius-xs) border border-hairline-soft bg-surface px-1.5 py-[1px] font-mono text-[10.5px] text-muted-ink transition-colors hover:border-hairline hover:text-ink"
              >
                {copied ? (
                  <CheckIcon size={10} className="text-diff-insert-ink" />
                ) : (
                  <CopyIcon size={10} className="opacity-70" />
                )}
                <span>{copied ? 'Copied' : shortId}</span>
              </button>
              {turnCount > 0 && (
                <>
                  <span aria-hidden>·</span>
                  <span className="tabular-nums">
                    {turnCount === 1 ? '1 turn' : `${turnCount} turns`}
                  </span>
                </>
              )}
              <span aria-hidden>·</span>
              <span className="tabular-nums">
                {ago === 'now' ? 'just now' : `${ago} ago`}
              </span>
            </div>
          )}

          <DialogTitle className="truncate text-[15px] leading-snug font-semibold text-ink">
            {session?.title}
          </DialogTitle>

          {cwd && (
            <div
              title={session?.cwd ?? undefined}
              className="flex items-center gap-1.5 text-[11.5px] text-muted-soft"
            >
              <FolderIcon size={11.5} className="shrink-0 opacity-70" />
              <span className="truncate font-mono">{cwd}</span>
            </div>
          )}

          {truncated && (
            <DialogDescription className="text-[11.5px] text-muted-soft">
              Long session: showing the beginning of the conversation.
            </DialogDescription>
          )}
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto bg-surface px-5 py-4">
          {error && <p className="type-small text-destructive">{error}</p>}
          {loading && !error && (
            <div className="flex items-center justify-center gap-2 py-10 text-[12.5px] text-muted-soft">
              <Loader2Icon size={14} className="animate-spin" />
              <span>Loading transcript…</span>
            </div>
          )}
          {!loading && !error && items.length === 0 && (
            <p className="py-10 text-center text-[12.5px] text-muted-soft">
              No messages in this session.
            </p>
          )}
          {!loading && !error && items.length > 0 && (
            <div className="flex flex-col gap-4">
              {items.map((item, i) => {
                if (item.kind === 'tools') {
                  return <ToolRunGroup key={i} tools={item.tools} />;
                }

                if (item.role === 'user') {
                  return (
                    <div key={i} className="flex justify-end">
                      <div className="max-w-[82%] rounded-[18px] rounded-br-[6px] bg-surface-card px-3.5 py-2 text-[13px] leading-[1.55] text-ink dark:bg-surface-strong">
                        <Markdown text={item.text} />
                      </div>
                    </div>
                  );
                }

                return (
                  <div
                    key={i}
                    className="min-w-0 text-[13px] leading-[1.6] text-prose"
                  >
                    <Markdown text={item.text} />
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {session && (
          <DialogFooter className="shrink-0 items-center justify-between gap-2 border-t border-hairline-soft bg-surface-card px-4 py-3 sm:flex-row">
            <Button
              variant="ghost"
              size="sm"
              className="mr-auto h-7 gap-1.5 px-2 text-[12px] text-muted-ink hover:text-ink"
              onClick={() =>
                void localApi()?.revealAgentSessionFile(session.filePath)
              }
            >
              <FolderOpenIcon size={12.5} />
              <span>Reveal source file</span>
            </Button>

            <div className="flex items-center gap-2">
              {command && onRun && (
                <Button
                  variant={onImport ? 'outline' : 'default'}
                  size="sm"
                  className="h-7.5 gap-1.5 px-2.5 text-[12px]"
                  onClick={() => {
                    onRun(command);
                    onClose();
                  }}
                >
                  <PlayIcon size={11} />
                  <span>Resume in terminal</span>
                </Button>
              )}
              {onImport && (
                <Button
                  variant="default"
                  size="sm"
                  disabled={importing}
                  className="h-7.5 gap-1.5 px-3 text-[12px]"
                  onClick={() => onImport(session)}
                >
                  {importing ? (
                    <Loader2Icon size={12} className="animate-spin" />
                  ) : (
                    <MessageSquarePlusIcon size={12} />
                  )}
                  <span>{importing ? 'Importing…' : 'Continue in Boxy'}</span>
                </Button>
              )}
            </div>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
