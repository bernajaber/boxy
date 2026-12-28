import type {RecalledEntry, StepUsage} from '@n8n-werk/protocol';
import {
  APP_TOOLS,
  FIND_TOOLS,
  LOAD_SKILL,
  parseMcpToolName,
  SPAWN_AGENT,
} from '@n8n-werk/protocol';
import {ARTIFACT_TOOLS} from '@n8n-werk/protocol/host-api/artifacts';
import {SHOW_CANVAS, SHOW_PAGE} from '@n8n-werk/protocol/host-api/canvas';
import {SHOW_PREVIEW} from '@n8n-werk/protocol/host-api/preview';
import {SHOW_VIEW} from '@n8n-werk/protocol/host-api/view-tool';

import {JOB_TOOLS, jobOfCall} from './job-refs';
import type {Item} from './transcript-reducer';

export type ToolItem = Extract<Item, {kind: 'tool'}>;
export type ApprovalItem = Extract<Item, {kind: 'approval'}>;
export type ActivityItem = ToolItem | ApprovalItem;

export type Grouped =
  | Exclude<Item, {kind: 'tool' | 'turn-end'}>
  /** A finished turn's work before its final message, collapsed. */
  | {
      kind: 'worked';
      id: string;
      durationMs?: number;
      steps: StepUsage[];
      /** How many turns come after this one, to find it where turns are counted differently. */
      turnsAfter: number;
      items: Grouped[];
      /** A bot's turn: its work sits under the answer, out of sight until asked for (see `bot-turns.ts`). */
      bot?: true;
    }
  | {kind: 'activity'; id: string; items: ActivityItem[]}
  /**
   * Subagents started together, shown as one card rather than folded into activity: they run for a while, and their
   * progress is worth seeing.
   */
  | {kind: 'agents'; id: string; calls: ToolItem[]}
  /** Threads the agent started one after another, approved and not failed, shown together as one card. */
  | {
      kind: 'threads';
      id: string;
      items: {approval: ApprovalItem; call?: ToolItem}[];
    }
  /** Several pending approvals waiting at the same time, shown in one compact card instead of stacked cards. */
  | {
      kind: 'approvals';
      id: string;
      items: ApprovalItem[];
    }
  /** In a bot's conversation: another bot it handed work to, shown as who it asked (see `bot-turns.ts`). */
  | {
      kind: 'asked-bot';
      id: string;
      call: ToolItem;
      answered?: true;
      reply?: true;
    }
  /** A change to Boxy the agent proposed, with the tool call applying it. */
  | {kind: 'proposal'; id: string; approval: ApprovalItem; call?: ToolItem}
  /** Questions the agent asked, standing in for the `ask_user` call; they stay in place once answered. */
  | {kind: 'question'; id: string; approval: ApprovalItem}
  /** A component the agent rendered, live; it stays out of the folded work so the user can keep trying it. */
  | {kind: 'preview'; id: string; call: ToolItem}
  /** The end of a finished turn, where a new thread can branch off with the first `turns` turns. */
  | {
      kind: 'fork-point';
      id: string;
      turns: number;
      at?: number;
      /** Long-term memory entries brought up for the agent during the turn. */
      recalled?: RecalledEntry[];
    };

/**
 * Splits finished turns so everything before the last assistant message folds into one "Worked for…" block,
 * leaving that message (and any closing notice) visible. Turns still running are grouped as usual.
 * `finishedBefore`: turns finished before `items` starts, when grouping only the tail of a transcript.
 */
export function groupItems(items: Item[], finishedBefore = 0): Grouped[] {
  const out: Grouped[] = [];
  let turn: Item[] = [];
  let turnsLeft = items.filter(startsTurn).length;
  let finished = finishedBefore;

  for (const item of items) {
    if (startsTurn(item)) {
      turnsLeft--;
      out.push(...groupActivity(turn), item as Grouped);
      turn = [];
    } else if (item.kind === 'turn-end') {
      finished++;
      out.push(...foldTurn(turn, item, turnsLeft), {
        kind: 'fork-point',
        id: `fork-${item.id}`,
        turns: finished,
        at: item.at,
        ...(item.recalled && {recalled: item.recalled}),
      });

      turn = [];
    } else turn.push(item);
  }

  out.push(...groupActivity(turn));

  return out;
}

/** A message that steered a turn is part of that turn's work, so it folds with it. */
export const startsTurn = (i: Item) => i.kind === 'user' && !i.steered;

export interface GroupCache {
  group: typeof groupItems;
  finishedBefore: number;
  prefix: Item[];
  grouped: Grouped[];
  finished: number;
}

const byTranscript = new WeakMap<
  Item[],
  {prefix: GroupCache; rows: Grouped[]}
>();

/** Maps a cached `groupItemsCached` output to its unchanged prefix array so downstream passes can reuse prefix work. */
const groupedPrefix = new WeakMap<Grouped[], Grouped[]>();

/** The stable grouped prefix reused to build `rows`, if `rows` came from `groupItemsCached`. */
export function groupedPrefixOf(rows: Grouped[]): Grouped[] | undefined {
  return groupedPrefix.get(rows);
}

/**
 * Groups `items` like groupItems, but reuses the groups of every turn before the last one when those items haven't
 * changed. A streamed reply changes only the last turn, so each frame regroups that turn instead of the whole thread,
 * and earlier groups keep their identity, so memoized rows skip comparing their contents.
 */
export function groupItemsCached(
  items: Item[],
  cache: {current: GroupCache | null},
  group: (items: Item[], finishedBefore?: number) => Grouped[] = groupItems,
  finishedBefore = 0,
): Grouped[] {
  const hit = byTranscript.get(items);

  if (
    hit?.prefix.group === group &&
    hit.prefix.finishedBefore === finishedBefore
  ) {
    cache.current = hit.prefix;

    return hit.rows;
  }

  const start = items.findLastIndex(startsTurn);

  if (start <= 0) {
    cache.current = null;

    return group(items, finishedBefore);
  }

  const prev = cache.current;
  let reuse =
    prev?.group === group &&
    prev.finishedBefore === finishedBefore &&
    prev.prefix.length === start;

  for (let i = 0; reuse && i < start; i++)
    if (prev!.prefix[i] !== items[i]) reuse = false;

  if (!reuse) {
    const prefix = items.slice(0, start);
    cache.current = {
      group,
      finishedBefore,
      prefix,
      // Turns after each prefix turn are counted from the whole thread: the prefix is followed by one more.
      grouped: group(prefix, finishedBefore).map(g =>
        g.kind === 'worked' ? {...g, turnsAfter: g.turnsAfter + 1} : g,
      ),
      finished:
        finishedBefore + prefix.filter(i => i.kind === 'turn-end').length,
    };
  }

  const c = cache.current!;

  const rows = [...c.grouped, ...group(items.slice(start), c.finished)];
  byTranscript.set(items, {prefix: c, rows});
  groupedPrefix.set(rows, c.grouped);

  return rows;
}

function foldTurn(
  turn: Item[],
  end: Extract<Item, {kind: 'turn-end'}>,
  turnsAfter: number,
): Grouped[] {
  // A stopped turn has no reply to sum it up: folding would hide what it did, and any message that steered it.
  if (end.stopped) return groupActivity(turn);
  const lastReply = turn.findLastIndex(isAssistantReply);
  const before =
    lastReply === -1
      ? turn.filter(i => i.kind !== 'notice')
      : turn.slice(0, lastReply);

  // Previews, and threads started or moved (they go on after the turn), stay in view with the calls drawing them.
  const kept = keptInView(before);
  const inView = before.filter(i => kept.has(i));
  const body = before.filter(i => !kept.has(i));
  const tail = [
    ...inView,
    ...(lastReply === -1
      ? turn.filter(i => i.kind === 'notice')
      : turn.slice(lastReply)),
  ];

  // A plain reply with no work before it has nothing to collapse.
  if (body.length === 0) return groupActivity(tail);

  return [
    {
      kind: 'worked',
      id: `worked-${end.id}`,
      durationMs: end.durationMs,
      steps: end.steps,
      turnsAfter,
      items: groupActivity(body),
    },
    ...groupActivity(tail),
  ];
}

/**
 * What a finished turn leaves out of its "Worked for…" block: previews it showed, threads it started or moved into
 * another checkout, and bots it made or changed, each with the tool call applying it. One that was declined or failed
 * folds like any other work.
 */
export function keptInView(items: Item[]): Set<Item> {
  const calls = new Map(
    items.flatMap(i => (i.kind === 'tool' ? [[i.id, i] as const] : [])),
  );

  // A card skipped because nobody answered stays in view, so the user can still run it now.
  // Memory events also stay out of the fold so segmentsOf moves them to the turn footer instead of splitting work.
  const kept = new Set<Item>(
    items.filter(
      i =>
        isPreview(i) ||
        i.kind === 'memory' ||
        (i.kind === 'approval' && i.expired),
    ),
  );

  for (const i of items) {
    if (
      i.kind !== 'approval' ||
      i.status !== 'approved' ||
      i.action.kind !== 'app' ||
      (i.action.proposal.domain !== 'thread' &&
        i.action.proposal.domain !== 'worktree' &&
        i.action.proposal.domain !== 'bot')
    )
      continue;
    const call = i.callId ? calls.get(i.callId) : undefined;
    if (call?.status === 'error') continue;
    kept.add(i);
    if (call) kept.add(call);
  }

  return kept;
}

/** An assistant item with visible text; whitespace-only deltas before tool calls are ignored. */
export const isAssistantReply = (i: Item): boolean =>
  i.kind === 'assistant' && i.text.trim().length > 0;

/** A preview that was shown; one that failed stays a tool row, with the reason. */
const isPreview = (i: Item): boolean =>
  i.kind === 'tool' &&
  (ARTIFACT_TOOLS.has(i.tool) || i.tool === SHOW_VIEW) &&
  i.status === 'ok';

/** "1m 23s", "45s", "2h 5m". */
export function formatDuration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;

  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * Folds runs of tool calls (and already-answered approvals) into one collapsible line; pending approvals stay
 * prominent, and proposals stay as cards that stand in for their tool call.
 */
export function groupActivity(items: Item[]): Grouped[] {
  // Calls drawn by their approval's card instead of a tool row.
  const proposalCalls = new Set(
    items.flatMap(i =>
      i.kind === 'approval' &&
      (i.action.kind === 'app' || i.action.kind === 'question') &&
      i.callId
        ? [i.callId]
        : [],
    ),
  );

  const calls = new Map(
    items.flatMap(i =>
      i.kind === 'tool' && proposalCalls.has(i.id) ? [[i.id, i] as const] : [],
    ),
  );

  const out: Grouped[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (
      item.kind === 'turn-end' ||
      (item.kind === 'assistant' && !item.text.trim()) ||
      (item.kind === 'tool' && proposalCalls.has(item.id))
    )
      continue;

    if (item.kind === 'tool' && item.tool === SPAWN_AGENT) {
      const last = out.at(-1);
      if (last?.kind === 'agents') last.calls.push(item);
      else out.push({kind: 'agents', id: `agents-${item.id}`, calls: [item]});
      continue;
    }

    if (isPreview(item)) {
      out.push({kind: 'preview', id: item.id, call: item as ToolItem});
      continue;
    }

    if (item.kind === 'approval' && item.action.kind === 'app') {
      const call = item.callId ? calls.get(item.callId) : undefined;

      if (
        item.action.proposal.domain === 'thread' &&
        item.action.proposal.action !== 'update' &&
        item.action.proposal.action !== 'schedule' &&
        item.status === 'approved' &&
        call?.status !== 'error'
      ) {
        const last = out.at(-1);
        if (last?.kind === 'threads') last.items.push({approval: item, call});
        else
          out.push({
            kind: 'threads',
            id: `threads-${item.id}`,
            items: [{approval: item, call}],
          });
        continue;
      }

      out.push({kind: 'proposal', id: item.id, approval: item, call});

      continue;
    }

    if (item.kind === 'approval' && item.action.kind === 'question') {
      out.push({kind: 'question', id: item.id, approval: item});
      continue;
    }

    // Keep a contiguous run of 2+ batchable approvals together in one stable card as long as
    // at least one item in the run is still pending, so answering a single row doesn't make it
    // vanish, shift the remaining rows, or morph the card mid-triage.
    if (isBatchableApproval(item)) {
      let end = i + 1;
      while (end < items.length && isBatchableApproval(items[end]!)) end++;

      if (end - i >= 2) {
        const run = items.slice(i, end) as ApprovalItem[];

        if (run.some(a => a.status === 'pending')) {
          out.push({
            kind: 'approvals',
            id: `approvals-${run[0]!.id}`,
            items: run,
          });

          i = end - 1;
          continue;
        }
      }
    }

    const quiet =
      item.kind === 'tool' ||
      (item.kind === 'approval' && item.status !== 'pending' && !item.expired);

    if (!quiet) {
      out.push(item as Grouped);
      continue;
    }

    const last = out.at(-1);
    // A wait on or stop of a background command started in this same run of calls shows on that command's row
    // (its "agent is waiting" and how it ended), so it isn't a row of its own.
    if (
      item.kind === 'tool' &&
      JOB_TOOLS.has(item.tool) &&
      item.status !== 'error' &&
      last?.kind === 'activity' &&
      startedIn(last.items, item)
    )
      continue;
    if (last?.kind === 'activity') last.items.push(item as ActivityItem);
    else
      out.push({
        kind: 'activity',
        id: `activity-${item.id}`,
        items: [item as ActivityItem],
      });
  }

  return out;
}

/** Standard approvals (excluding follow-up reply cards and expired ones) that can sit together in a batch card. */
function isBatchableApproval(item: Item | Grouped): item is ApprovalItem {
  return (
    item.kind === 'approval' &&
    !item.expired &&
    item.action.kind !== 'app' &&
    item.action.kind !== 'question' &&
    !(item.action.kind === 'mcp' && item.action.followReply)
  );
}

/** Whether the background command a wait or stop acted on was started by one of these calls. */
function startedIn(items: readonly ActivityItem[], call: ToolItem): boolean {
  const waitingId = items.find(
    (i): i is ToolItem =>
      i.kind === 'tool' && i.job?.state === 'running' && i.job.waiting,
  )?.job?.id;

  const id = jobOfCall(call, waitingId);

  return (
    id !== undefined &&
    items.some(i => i.kind === 'tool' && (i as ToolItem).job?.id === id)
  );
}

export const TOOL_VERBS: Record<string, [string, string]> = {
  read_file: ['read', 'file'],
  list_files: ['listed', 'folder'],
  run_command: ['ran', 'command'],
  run_script: ['completed', 'step'],
  command_output: ['waited on', 'command'],
  command_stop: ['stopped', 'command'],
  search: ['searched', 'time'],
  grep: ['searched', 'time'],
  write_file: ['wrote', 'file'],
  edit_file: ['edited', 'file'],
  multi_edit: ['edited', 'file'],
  [SPAWN_AGENT]: ['ran', 'subagent'],
  [SHOW_PAGE]: ['showed', 'page'],
  [SHOW_PREVIEW]: ['showed', 'page'],
  [SHOW_CANVAS]: ['showed', 'page'],
  [SHOW_VIEW]: ['showed', 'card'],
  ask_user: ['asked', 'question'],
  memory: ['checked memory', 'time'],
  browser_open: ['opened', 'page'],
  browser_read: ['read', 'page'],
  browser_run: ['ran', 'browser script'],
  browser_click: ['clicked', 'time'],
  browser_type: ['typed', 'time'],
  browser_navigate: ['navigated', 'time'],
  browser_eval: ['ran', 'page script'],
  browser_screenshot: ['took', 'screenshot'],
  read_history: ['read history', 'time'],
};

/** What a call is doing, in the -ing form, for a call that hasn't finished yet. */
const TOOL_PROGRESS: Record<string, string> = {
  read_file: 'reading file',
  list_files: 'listing folder',
  run_command: 'running command',
  run_script: 'working',
  command_output: 'waiting on command',
  command_stop: 'stopping command',
  search: 'searching',
  grep: 'searching',
  write_file: 'writing file',
  edit_file: 'editing file',
  multi_edit: 'editing file',
  [SPAWN_AGENT]: 'running subagent',
  [SHOW_PAGE]: 'checking page',
  [SHOW_PREVIEW]: 'building preview',
  [SHOW_CANVAS]: 'drawing canvas',
  [SHOW_VIEW]: 'drawing card',
  [LOAD_SKILL]: 'loading skill',
  [FIND_TOOLS]: 'looking up tools',
  ask_user: 'asking',
  memory: 'checking memory',
  browser_open: 'opening page',
  browser_read: 'reading page',
  browser_run: 'driving browser',
  browser_click: 'clicking',
  browser_type: 'typing',
  browser_navigate: 'navigating',
  browser_eval: 'running page script',
  browser_screenshot: 'taking screenshot',
  read_history: 'reading history',
};

function scriptTitle(input: unknown): string | undefined {
  const title =
    input && typeof input === 'object'
      ? (input as {title?: unknown}).title
      : undefined;

  if (typeof title !== 'string') return undefined;
  const trimmed = title.trim();

  return trimmed || undefined;
}

export function progressLabel(tool: string, input?: unknown): string {
  if (tool === 'run_script') {
    const title = scriptTitle(input);
    if (title) return /[….]\.{0,2}$/.test(title) ? title : `${title}…`;
  }

  const known = TOOL_PROGRESS[tool];
  if (known) return `${known}…`;
  const mcp = parseMcpToolName(tool);
  if (mcp) return `${mcp.tool.replace(/_/g, ' ')}…`;

  return `${tool.replace(/_/g, ' ')}…`;
}

/**
 * How reads by the tools that manage Boxy are summed up; their changes show as cards instead. Lookups in the tool
 * catalog read the same way. (Calls through the catalog arrive named after the tool they ran: an MCP server's shows
 * with its logo, Boxy's own as that tool.)
 */
export const APP_TOOL_LABELS: Record<string, string> = {
  [APP_TOOLS.mcp]: 'checked MCP servers',
  [APP_TOOLS.settings]: 'checked settings',
  [APP_TOOLS.worktree]: 'checked worktrees',
  [APP_TOOLS.workspace]: 'checked workspaces',
  [APP_TOOLS.thread]: 'checked threads',
  // Their names before the renames, so older threads still read the same.
  loop_mcp: 'checked MCP servers',
  loop_settings: 'checked settings',
  loop_worktree: 'checked worktrees',
  loop_workspace: 'checked workspaces',
  loop_threads: 'checked threads',
  rokura_mcp: 'checked MCP servers',
  rokura_settings: 'checked settings',
  loop_project: 'checked workspaces',
  [FIND_TOOLS]: 'looked up tools',
};

/**
 * One piece of a group's summary. MCP calls are merged per server so its logo shows once,
 * with the distinct tools it ran (humanized) and how many calls that was in total.
 */
export interface LabelPart {
  text: string;
  mcp?: {server: string; tools: string[]; count: number};
  /** Extra detail shown on hover when the label itself was shortened or rolled up. */
  title?: string;
}

const EXPLORE_TOOLS = new Set(['read_file', 'list_files', 'search', 'grep']);

/**
 * Completed work (rolled up and ordered by signal) alongside any calls still running.
 * Keeps `ActivityGroup` short on a single line while letting `activityLabel` flatten both.
 */
export function activitySummary(items: ActivityItem[]): {
  done: LabelPart[];
  live: string[];
} {
  const exploreCounts = new Map<
    string,
    {tool: string; calls: number; paths: Set<string>}
  >();

  const exploredFiles = new Set<string>();

  const counts = new Map<
    string,
    {tool: string; calls: number; paths: Set<string>; priority: number}
  >();

  const servers = new Map<string, {tools: Set<string>; count: number}>();
  const skills = new Set<string>();
  const writing: string[] = [];

  for (const i of items) {
    if (i.kind !== 'tool') continue;

    // A call still being written or still running hasn't finished, so it reads as what it's doing.
    if (i.writing || i.status === 'running') {
      writing.push(progressLabel(i.tool, i.input));

      continue;
    }

    const mcp = parseMcpToolName(i.tool);

    if (mcp) {
      const s = servers.get(mcp.server) ?? {
        tools: new Set<string>(),
        count: 0,
      };

      s.tools.add(mcp.tool.replace(/_/g, ' '));
      s.count++;
      servers.set(mcp.server, s);
      continue;
    }

    if (i.tool === LOAD_SKILL) {
      skills.add(skillName(i.input));
      continue;
    }

    if (EXPLORE_TOOLS.has(i.tool)) {
      const verbs = TOOL_VERBS[i.tool];
      const key = verbs ? verbs.join(' ') : i.tool;
      const path = i.tool === 'read_file' ? filePath(i.input) : undefined;
      const entry = exploreCounts.get(key) ?? {
        tool: i.tool,
        calls: 0,
        paths: new Set<string>(),
      };

      entry.calls++;

      if (path) {
        entry.paths.add(path);
        exploredFiles.add(path);
      }

      exploreCounts.set(key, entry);
      continue;
    }

    // Tools that read the same ("edited" for edit_file and multi_edit) share one entry, and file tools count
    // distinct files rather than calls, so five edits to one file read "edited 1 file".
    const verbs = TOOL_VERBS[i.tool];
    const key = verbs ? verbs.join(' ') : i.tool;
    const path = verbs?.[1] === 'file' ? filePath(i.input) : undefined;
    const priority =
      i.tool === 'edit_file' ||
      i.tool === 'multi_edit' ||
      i.tool === 'write_file'
        ? 1
        : i.tool === 'run_command'
          ? 2
          : i.tool in APP_TOOL_LABELS
            ? 5
            : 4;

    const entry = counts.get(key) ?? {
      tool: i.tool,
      calls: 0,
      paths: new Set<string>(),
      priority,
    };

    entry.calls++;
    if (path) entry.paths.add(path);
    counts.set(key, entry);
  }

  const ordered: {priority: number; part: LabelPart}[] = [];

  for (const {tool, calls, paths, priority} of counts.values()) {
    if (tool in APP_TOOL_LABELS) {
      ordered.push({priority, part: {text: APP_TOOL_LABELS[tool]!}});
      continue;
    }

    // A bot handing work over reads as whom it asked: "asked Scout".
    if (tool === 'message_bot') {
      const names = new Set(
        items.flatMap(i => {
          const bot =
            i.kind === 'tool' && i.tool === tool
              ? (i.input as {bot?: unknown})?.bot
              : undefined;

          return typeof bot === 'string' ? [bot] : [];
        }),
      );

      const answers = items.every(
        i =>
          i.kind === 'tool' &&
          i.tool === tool &&
          (i.input as {answering?: unknown})?.answering === true,
      );

      ordered.push({
        priority: 2.5,
        part: {
          text: `${answers ? 'replied to' : 'asked'} ${[...names].join(', ') || 'another bot'}`,
        },
      });

      continue;
    }

    const [verb, noun] = TOOL_VERBS[tool] ?? [tool.replace(/_/g, ' '), 'time'];
    const n = paths.size > 0 ? paths.size : calls;

    ordered.push({
      priority,
      part: {text: `${verb} ${n} ${noun}${n === 1 ? '' : 's'}`},
    });
  }

  for (const [server, s] of servers) {
    ordered.push({
      priority: 2.5,
      part: {
        text: server,
        mcp: {server, tools: [...s.tools], count: s.count},
      },
    });
  }

  if (exploreCounts.size >= 2) {
    const breakdown = [...exploreCounts.values()]
      .map(({tool, calls, paths}) => {
        const [verb, noun] = TOOL_VERBS[tool] ?? [
          tool.replace(/_/g, ' '),
          'time',
        ];

        const n = paths.size > 0 ? paths.size : calls;

        return `${verb} ${n} ${noun}${n === 1 ? '' : 's'}`;
      })
      .join(' · ');

    const text =
      exploredFiles.size > 0
        ? `explored ${exploredFiles.size} ${exploredFiles.size === 1 ? 'file' : 'files'}`
        : 'explored workspace';

    ordered.push({priority: 3, part: {text, title: breakdown}});
  } else if (exploreCounts.size === 1) {
    const {tool, calls, paths} = [...exploreCounts.values()][0]!;
    const [verb, noun] = TOOL_VERBS[tool] ?? [tool.replace(/_/g, ' '), 'time'];
    const n = paths.size > 0 ? paths.size : calls;
    ordered.push({
      priority: 3,
      part: {text: `${verb} ${n} ${noun}${n === 1 ? '' : 's'}`},
    });
  }

  if (skills.size > 0) {
    ordered.push({
      priority: 4.5,
      part: {
        text: `loaded ${skills.size} ${skills.size === 1 ? 'skill' : 'skills'}`,
        title: [...skills].join(', '),
      },
    });
  }

  ordered.sort((a, b) => a.priority - b.priority);

  return {done: ordered.map(o => o.part), live: [...new Set(writing)]};
}

export function activityLabel(items: ActivityItem[]): LabelPart[] {
  const {done, live} = activitySummary(items);
  const parts: LabelPart[] = [...done, ...live.map(text => ({text}))];

  if (parts.length === 0) return [{text: 'Reviewed changes'}];
  const first = parts[0]!;
  if (!first.mcp)
    parts[0] = {
      ...first,
      text: first.text.charAt(0).toUpperCase() + first.text.slice(1),
    };

  return parts;
}

function filePath(input: unknown): string | undefined {
  const path =
    input && typeof input === 'object'
      ? (input as {path?: unknown}).path
      : undefined;

  return typeof path === 'string' ? path : undefined;
}

function skillName(input: unknown): string {
  const name =
    input && typeof input === 'object'
      ? (input as {name?: unknown}).name
      : undefined;

  return typeof name === 'string' ? name : 'skill';
}
