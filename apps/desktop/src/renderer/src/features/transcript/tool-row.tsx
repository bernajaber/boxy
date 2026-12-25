import {
  parseMcpToolName,
  shortCommand,
  toolCallSubject,
} from '@n8n-werk/protocol';
import {useContext, useEffect, useRef, useState} from 'react';

import {CodePre} from '@/components/code-block';
import {FileTree} from '@/components/file-tree';
import {ChevronRightIcon, SpinnerIcon} from '@/components/icons';
// From its own file: the changes index pulls in file-changes, which imports this feature back.
import {useArtifacts} from '@/features/artifacts/context';
import {ChangeCard, ExcerptCard} from '@/features/changes/change-card';
import {McpLogo} from '@/features/mcp';
import {CommandTerminal} from '@/features/terminal';
import {useReducedMotion} from '@/lib/accessibility';
import {cn} from '@/lib/utils';

import {type EditStrings, multiEditStrings} from './edit-input';
import {ExpandedContext, isOpen, setOpen, toolKey} from './expanded';
import {APP_TOOL_LABELS, progressLabel} from './group-items';
import {
  JOB_TOOLS,
  JobIndexContext,
  type JobRef,
  jobOfCall,
  showJobRow,
} from './job-refs';
import {ScriptResult, ScriptSummary} from './script-result';
import {
  clock,
  commandInput,
  commandState,
  editStrings,
  stopJob,
} from './tool-calls';
import type {Item, JobInfo} from './transcript-reducer';

// Results line up with the status icon's left edge, i.e. the summary's left padding.
const RESULT_MARGIN = 'mt-1.5 mr-0 mb-2 ml-1.5';

/** What an MCP call was asked to do, on one line. */
function inputPreview(input: unknown): string {
  const subject = toolCallSubject(input);
  if (subject) return subject;
  if (!input || typeof input !== 'object') return '';
  const values = Object.values(input as Record<string, unknown>);
  const text = values.find((v): v is string => typeof v === 'string');

  return text ?? (values.length > 0 ? JSON.stringify(input) : '');
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Short labels for the built-in tools, shown in a muted column before what the call acted on. */
const TOOL_LABELS: Record<string, string> = {
  read_file: 'Read',
  list_files: 'List',
  run_command: 'Run',
  run_script: 'Step',
  search: 'Search',
  grep: 'Search',
  write_file: 'Write',
  edit_file: 'Edit',
  multi_edit: 'Edit',
  show_page: 'Page',
  show_canvas: 'Page',
  show_preview: 'Page',
  spawn_agent: 'Agent',
  load_skill: 'Skill',
  ask_user: 'Ask',
  memory: 'Memory',
  read_history: 'History',
  browser_open: 'Open',
  browser_read: 'Read page',
  browser_run: 'Browser',
  browser_click: 'Click',
  browser_type: 'Type',
  browser_navigate: 'Browse',
  browser_eval: 'Script',
  browser_screenshot: 'Screenshot',
  command_output: 'Wait',
  command_stop: 'Stop',
  message_bot: 'Asked',
};

/** A tool's label: its short name when it has one, else its ID with words split and capitalized. */
function toolLabel(tool: string): string {
  return TOOL_LABELS[tool] ?? capitalize(tool.replace(/_/g, ' '));
}

/** The line range a read_file call asked for, e.g. ":40-89" or ":40+"; empty when it read from the top with no limit. */
function readRange(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const {offset, limit} = input as Record<string, unknown>;
  const start = typeof offset === 'number' && offset > 0 ? offset : 1;
  if (typeof limit === 'number' && limit > 0)
    return `:${start}-${start + limit - 1}`;

  return start > 1 ? `:${start}+` : '';
}

/** What the call acted on: the command, the search pattern, or the path (with the line range for reads). */
function toolSubject(tool: string, input: unknown): string {
  if (input && typeof input === 'object') {
    const {command, pattern, bot, message, title} = input as Record<
      string,
      unknown
    >;

    if (typeof command === 'string') return command.split('\n')[0]!;
    if (typeof pattern === 'string') return pattern;
    if (
      (tool === 'browser_run' || tool === 'run_script') &&
      typeof title === 'string' &&
      title.trim()
    )
      return title.trim();
    // A bot handing work over: whom, then what.
    if (tool === 'message_bot' && typeof bot === 'string')
      return typeof message === 'string'
        ? `${bot}: ${message.split('\n')[0]}`
        : bot;
  }

  const subject = toolCallSubject(input) ?? '';

  return tool === 'read_file' && subject ? subject + readRange(input) : subject;
}

export function ToolRow({item}: {item: Extract<Item, {kind: 'tool'}>}) {
  const mcp = parseMcpToolName(item.tool);
  const appLabel = APP_TOOL_LABELS[item.tool];
  // The result only mounts while open: React renders closed <details> content anyway, and an edit's
  // diff is a Monaco editor, too heavy to build or keep mounted for every call in a long thread.
  // Open state lives in the transcript's store, so the row stays open when the finished turn's fold remounts it.
  const expanded = useContext(ExpandedContext);
  const keys = [toolKey(item.id)];
  const open = isOpen(expanded, keys);
  const [renderBody, setRenderBody] = useState(open);
  const path = toolCallSubject(item.input) ?? '';
  const {openCommand, canSplit} = useArtifacts();
  const command = item.tool === 'run_command' ? commandInput(item.input) : null;
  const shown = command ? commandState(item) : null;
  const job = shown?.job;
  const status = shown?.status ?? item.status;
  const details = useRef<HTMLDetailsElement>(null);
  const jobs = useContext(JobIndexContext);
  // A wait or stop names the command it acted on, and links to that command's row.
  const actedOn = JOB_TOOLS.has(item.tool)
    ? jobOfCall(item, jobs.waitingId)
    : undefined;

  const ref = actedOn ? jobs.byId.get(actedOn) : undefined;
  // A command left running in the background opens once, so its output streams in view.
  const jobId = job?.state === 'running' ? job.id : undefined;
  useEffect(() => {
    if (jobId && details.current && !details.current.open)
      details.current.open = true;
  }, [jobId]);

  return (
    <details
      ref={details}
      data-job-id={job?.id}
      // What a quote of its output says it's of (features/comments).
      data-quote-tool={item.tool}
      data-quote-subject={
        mcp ? mcp.tool : toolSubject(item.tool, item.input) || item.summary
      }
      data-quote-item={item.id}
      className="group/tool type-small"
      open={open}
      onToggle={e => {
        // React also runs this for <details> nested in the result.
        if (e.target !== e.currentTarget) return;
        const next = e.currentTarget.open;
        setOpen(expanded, keys, next);
        setRenderBody(next);
      }}
    >
      <summary
        onClick={e => {
          const details = e.currentTarget
            .parentElement as HTMLDetailsElement | null;

          if (details && !details.open) setRenderBody(true);
        }}
        className="group/summary flex cursor-pointer list-none items-center gap-2 rounded-(--radius-sm) py-1.5 pr-2.5 pl-1.5 text-muted-ink transition-[background-color] duration-(--duration-fast) ease-(--ease-out) hover:bg-floor-hover [&::-webkit-details-marker]:hidden"
      >
        {mcp ? (
          <span
            className={cn(
              'inline-flex shrink-0 items-center gap-1.5 text-[12.5px] font-semibold',
              status === 'error' ? 'text-danger' : 'text-ink',
            )}
          >
            <McpLogo server={mcp.server} />
            {mcp.tool}
          </span>
        ) : appLabel ? (
          <span
            className={cn(
              'min-w-0 truncate text-[12.5px] font-semibold',
              status === 'error' ? 'text-danger' : 'text-ink',
            )}
          >
            {item.writing || item.status === 'running'
              ? capitalize(progressLabel(item.tool))
              : (item.summary ?? capitalize(appLabel))}
          </span>
        ) : (
          <span
            className={cn(
              'min-w-14 shrink-0 text-[12px] whitespace-nowrap',
              status === 'error' ? 'text-danger' : 'text-muted-soft',
            )}
          >
            {toolLabel(item.tool)}
          </span>
        )}
        {mcp || appLabel ? (
          <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted-soft">
            {mcp && item.writing ? (
              <span className="animate-thinking">
                {capitalize(progressLabel(item.tool, item.input))}
              </span>
            ) : mcp ? (
              inputPreview(item.input)
            ) : (
              ''
            )}
          </span>
        ) : (
          <span
            className="min-w-0 flex-1 truncate font-mono text-[12px] font-medium text-ink"
            title={item.summary}
          >
            {item.writing ? (
              <span className="animate-thinking font-sans font-normal text-muted-soft">
                {capitalize(progressLabel(item.tool, item.input))}
              </span>
            ) : JOB_TOOLS.has(item.tool) ? (
              jobCallSubject(item, ref)
            ) : (
              toolSubject(item.tool, item.input) || item.summary
            )}
          </span>
        )}
        {item.tool === 'run_script' && status === 'ok' && (
          <ScriptSummary item={item} />
        )}
        {job ? (
          <JobStatus job={job} />
        ) : item.status === 'running' ? (
          <RunningIndicator startedAt={item.startedAt} />
        ) : status === 'error' ? (
          <span className="ml-auto inline-flex shrink-0 items-center rounded-(--radius-sm) bg-danger/12 px-1.5 py-px text-[10.5px] font-medium text-danger">
            Failed
          </span>
        ) : null}
        {actedOn && ref && (
          <button
            type="button"
            onClick={e => {
              e.preventDefault();
              e.stopPropagation();
              showJobRow(actedOn, ref, openCommand);
            }}
            className={cn(
              'shrink-0 cursor-pointer rounded-(--radius-sm) px-1.5 py-px text-[11.5px] text-muted-soft transition-colors hover:bg-surface-strong hover:text-ink',
              item.status !== 'running' && status !== 'error' && 'ml-auto',
            )}
          >
            Show command
          </button>
        )}
        <ChevronRightIcon
          size={12}
          className="shrink-0 opacity-0 transition-[rotate,opacity] duration-(--duration-fast) ease-(--ease-out) group-open/tool:rotate-90 group-open/tool:opacity-100 group-hover/summary:opacity-100"
        />
      </summary>
      {!(renderBody || open) ? null : item.tool === 'run_script' ? (
        <ScriptResult item={item} label={toolLabel} />
      ) : item.tool === 'read_file' && item.status === 'ok' ? (
        <FileExcerpt output={item.output} path={path} />
      ) : command ? (
        <div className={RESULT_MARGIN}>
          <CommandTerminal
            {...command}
            output={shown!.output}
            streamed={shown!.streamed}
            running={status === 'running'}
            failed={status === 'error'}
            quoteItem={item.id}
            onOpenTab={
              openCommand && (() => openCommand(item.id, command.command))
            }
            onSplitTab={
              openCommand && canSplit
                ? edge => openCommand(item.id, command.command, edge)
                : undefined
            }
          />
        </div>
      ) : item.tool === 'list_files' && item.status === 'ok' ? (
        <FileTree className={RESULT_MARGIN} output={item.output} />
      ) : item.tool === 'edit_file' &&
        item.status === 'ok' &&
        editStrings(item.input) ? (
        <EditDiff path={path} input={editStrings(item.input)!} />
      ) : item.tool === 'multi_edit' &&
        item.status === 'ok' &&
        multiEditStrings(item.input).length > 0 ? (
        <EditDiff path={path} input={multiEditStrings(item.input)} />
      ) : (
        <CodePre className={RESULT_MARGIN}>
          {item.output || JSON.stringify(item.input, null, 2)}
        </CodePre>
      )}
    </details>
  );
}

/**
 * What a wait or stop acted on: the command's short name while it runs, then the tool's summary ("Waited for
 * fake-build.sh · exited 0 after 0:36"), which names it too.
 */
function jobCallSubject(
  item: Extract<Item, {kind: 'tool'}>,
  ref: JobRef | undefined,
): string {
  const name = ref ? (ref.description ?? shortCommand(ref.command)) : undefined;
  if (item.status === 'running') return name ?? 'background command';

  return item.summary ?? name ?? '';
}

/**
 * A background command's state at the row's right end: a "background" tag, then while it runs a live dot, the time
 * since it started (from the job, so it's right after a reload), whether the agent is waiting on it, and Stop.
 */
function JobStatus({job}: {job: JobInfo}) {
  const running = job.state === 'running';
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, 1000);

    return () => clearInterval(timer);
  }, [running]);

  const ended =
    job.state === 'exited'
      ? `exit ${job.exitCode ?? '?'}`
      : job.state === 'stopped'
        ? job.stoppedBy === 'user'
          ? 'stopped'
          : 'stopped by the agent'
        : 'ended when the app closed';

  return (
    <span className="ml-auto inline-flex shrink-0 items-center gap-2 text-muted-soft">
      <span className="rounded-(--radius-sm) bg-surface-strong px-1.5 py-px text-[10.5px] font-medium tracking-wide text-muted-ink uppercase">
        background
      </span>
      {running ? (
        <>
          {job.waiting && (
            <span className="text-[11.5px]">agent is waiting</span>
          )}
          <span className="relative inline-flex size-2">
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-success-ink opacity-60" />
            <span className="relative inline-flex size-2 rounded-full bg-success-ink" />
          </span>
          <span className="font-mono text-[11.5px] tabular-nums">
            {clock(now - job.startedAt)}
          </span>
          <button
            type="button"
            onClick={e => {
              // Inside the summary: stopping mustn't also open or close the row.
              e.preventDefault();
              stopJob(job.id);
            }}
            className="cursor-pointer rounded-(--radius-sm) border border-hairline px-1.5 py-px text-[11.5px] text-muted-ink transition-colors hover:border-danger hover:text-danger"
          >
            Stop
          </button>
        </>
      ) : (
        <span
          className={cn(
            'font-mono text-[11.5px]',
            job.state === 'exited' && job.exitCode !== 0 && 'text-danger',
          )}
        >
          {ended}
          {job.endedAt !== undefined &&
            ` · ${clock(job.endedAt - job.startedAt)}`}
        </span>
      )}
    </span>
  );
}

// One shared 250ms ticker for all visible RunningIndicator rows instead of N independent 100ms intervals.
const runningClockListeners = new Set<(now: number) => void>();
let runningClockTimer: ReturnType<typeof setInterval> | null = null;

function subscribeRunningClock(fn: (now: number) => void): () => void {
  runningClockListeners.add(fn);

  if (!runningClockTimer) {
    runningClockTimer = setInterval(() => {
      if (document.hidden) return;
      const now = Date.now();
      for (const listener of runningClockListeners) listener(now);
    }, 250);
  }

  return () => {
    runningClockListeners.delete(fn);

    if (runningClockListeners.size === 0 && runningClockTimer) {
      clearInterval(runningClockTimer);
      runningClockTimer = null;
    }
  };
}

/** A running call's spinner and elapsed seconds since it started, at the row's right end. */
function RunningIndicator({startedAt}: {startedAt?: number}) {
  const reduced = useReducedMotion();
  const [fallbackStart] = useState(() => Date.now());
  const start = startedAt ?? fallbackStart;
  const [now, setNow] = useState(fallbackStart);
  useEffect(() => {
    if (reduced) return;

    return subscribeRunningClock(setNow);
  }, [reduced]);

  return (
    <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-muted-soft">
      <SpinnerIcon size={12} />
      <span className="font-mono text-[11.5px] tabular-nums">
        {reduced
          ? 'Running'
          : `${(Math.max(0, now - start) / 1000).toFixed(1)}s`}
      </span>
    </span>
  );
}

/**
 * An edit_file call's change, or a multi_edit call's edits, as the Changes page shows a file. The header carries the
 * path and line counts, so the tool's "Edited …" message isn't repeated under it.
 */
function EditDiff({
  path,
  input,
}: {
  path: string;
  input: EditStrings | EditStrings[];
}) {
  return (
    <div className={RESULT_MARGIN}>
      <ChangeCard path={path} edits={Array.isArray(input) ? input : [input]} />
    </div>
  );
}

const NUMBERED_LINE = /^\s*(\d+)\|(.*)$/;

/**
 * read_file output is "    12|code" lines, optionally followed by a "[N more lines…]" note. The lines show as the
 * Changes page shows a file: the same card and the same Monaco view, numbered from where the read started.
 */
function FileExcerpt({output, path}: {output: string; path: string}) {
  const lines = output.split('\n');
  const matches = lines.map(l => NUMBERED_LINE.exec(l));
  const first = matches.findIndex(Boolean);
  if (first === -1)
    return <CodePre className={RESULT_MARGIN}>{output}</CodePre>;

  let end = first;
  while (end < matches.length && matches[end]) end++;
  const code = matches
    .slice(first, end)
    .map(m => m![2])
    .join('\n');

  const note = lines.slice(end).join('\n').trim();

  return (
    <div>
      <div className={RESULT_MARGIN}>
        <ExcerptCard
          path={path}
          code={code}
          startLine={Number(matches[first]![1])}
        />
      </div>
      {note && (
        <p className={cn(RESULT_MARGIN, 'type-caption text-muted-ink')}>
          {note}
        </p>
      )}
    </div>
  );
}
