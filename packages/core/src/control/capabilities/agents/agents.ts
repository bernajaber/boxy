import {randomUUID} from 'node:crypto';

import {
  type AgentEventInput,
  type ApprovalPolicy,
  type CoreEvent,
  displayText,
  SPAWN_AGENT,
  type ToolFileEdit,
  type TurnStatus,
  toolCallSubject,
  type Usage,
} from '@n8n-werk/protocol';
import type {LanguageModel, ModelMessage, ToolResultPart} from 'ai';
import {z} from 'zod';

import {Jobs} from '../../../execution/jobs.ts';
import type {Sandbox} from '../../../execution/sandbox.ts';
import {ScriptProcess} from '../../../execution/script-process.ts';
import type {NoteSource} from '../../../intelligence/context/notes.ts';
import type {AgentRole} from '../../../intelligence/context/system-prompt.ts';
import {withoutCompaction} from '../../../intelligence/memory/marks.ts';
import type {ModelHarness} from '../../../intelligence/models/harness/harness.ts';
import type {ProviderOptions} from '../../../intelligence/models/model-config.ts';
import {withUsage} from '../../../intelligence/models/usage/meter.ts';
import {
  COMMAND_OUTPUT,
  COMMAND_STOP,
  EDIT_FILE,
  LIST_FILES,
  MULTI_EDIT,
  READ_FILE,
  RUN_COMMAND,
  SEARCH,
  WRITE_FILE,
} from '../../../shared/tool-names.ts';
import {agentIdFor} from '../../loop/history.ts';
import type {ToolProvider} from '../providers.ts';
import {
  canSpawn,
  clip,
  toolFromDef,
  fail,
  ok,
  type SpawnContext,
  type ToolResult,
} from '../tools/define-tool.ts';
import {
  commandTools,
  type ToolName,
  type Tools,
  tools,
} from '../tools/registry.ts';
import {settleStopped} from '../tools/run-command.ts';
import {runScriptTool} from '../tools/run-script.ts';
import {readOnlyNamespaces, type ToolNamespace} from '../tools/tool-catalog.ts';

/** A subagent configuration: what it's for, how it's told to work, and what it may use. */
interface AgentType {
  /** What the subagent does, as the tool description states it. */
  description: string;
  role: AgentRole;
  tools: Tools;
  /**
   * The connected services' tools it gets, in a tool catalog of its own: `read` only the ones that read, allowed without
   * asking; `all` every one, under its policy.
   */
  services?: 'read' | 'all';
  /** The most it may do without asking; the thread's own policy caps it. Read-only when absent. */
  policy?: ApprovalPolicy;
  /** Gets its own child-scoped `Jobs` when the sandbox supports `longRunning`, auto-stopped when the subagent ends. */
  backgroundJobs?: boolean;
  maxSteps: number;
}

const pick = (...names: ToolName[]): Tools =>
  Object.fromEntries(names.map(n => [n, tools[n]]));

const SUBAGENT_INTRO =
  "You are a Boxy subagent: the main agent handed you a task and is waiting for your report. You can't see its conversation or ask the user anything; all you know about the task is in the message you get.";

const GENERAL_AGENT = 'general';
export const DEFAULT_SUBAGENT_MAX_STEPS = 200;

/** The single `general` subagent when access is read-only. */
const READ_ONLY_AGENT: AgentType = {
  description:
    'Run a read-only subagent on a task. It searches the workspace and connected services (read-only tools only) and returns a report.',
  role: {
    intro: SUBAGENT_INTRO,
    howToWork: `- You are read-only: you find and read, you never change anything. Only read-only commands run (ls, cat, rg, git log/diff/show, read-only curl GET/HEAD and the like), and of a connected service's tools you have only the ones that read.
- Search broadly first (list_files and search in the workspace; the tool catalog, when the context gives one, for a connected service), then read what matters. Call several tools in one reply when they don't depend on each other; they run at the same time.
- Stop as soon as you can answer. Don't read further than the task needs.
- Your final message is all the main agent gets, so make it the report: lead with the answer, cite places as path:line instead of pasting long code and records by their link or id, and say what you couldn't find or aren't sure of. Keep it under about 400 words unless the task asks for more.`,
  },
  tools: commandTools(pick(READ_FILE, LIST_FILES, SEARCH, RUN_COMMAND), false),
  services: 'read',
  maxSteps: DEFAULT_SUBAGENT_MAX_STEPS,
};

/** The single `general` subagent when access matches the thread. */
const THREAD_AGENT: AgentType = {
  description:
    "Run a subagent on a task. It works on its own in the workspace and connected services under this thread's approval policy (the user is asked where the policy says to) and returns a report.",
  role: {
    intro: SUBAGENT_INTRO,
    howToWork: `- You work under the thread's approval policy: edits, commands and service calls it doesn't allow on their own are put to the user, and what they reject comes back refused. Don't try to get round a refusal; say in your report what you couldn't do.
- Look before you act: read the files or records the task touches before changing them. Make focused changes in the style already there.
- Do only the task you were given. Other subagents may be working in the same workspace at the same time: keep to the files and records the task is about, and never revert changes you didn't make.
- In connected services, check something isn't there already before creating it. Don't send messages to people, delete, or change many things at once unless the task says to.
- Check your work where it landed: run the project's build, typecheck or tests when it has them, read back what you changed in a service.
- Your final message is all the main agent gets, so make it the report: lead with what you found, did or couldn't do, cite files as path:line and records by their link or id, and say how you checked any changes. Keep it under about 400 words unless the task asks for more.`,
  },
  tools: pick(
    READ_FILE,
    LIST_FILES,
    SEARCH,
    EDIT_FILE,
    MULTI_EDIT,
    WRITE_FILE,
    RUN_COMMAND,
    COMMAND_OUTPUT,
    COMMAND_STOP,
  ),
  services: 'all',
  // As much as the thread may do, and no more.
  policy: 'yolo',
  backgroundJobs: true,
  maxSteps: DEFAULT_SUBAGENT_MAX_STEPS,
};

/** A subagent's run, saved as it goes so it survives the app quitting or crashing and can be resumed. */
export interface AgentRecord {
  id: string;
  agent: string;
  description: string;
  task: string;
  /** The model it last ran on, by name. */
  model?: string;
  /** `running` while it works, and when the app stopped before it finished. */
  status: 'running' | TurnStatus;
  history: ModelMessage[];
  /** Results already in for the reply it was working through when last saved. */
  pending: ToolResultPart[];
  /** Its own transcript. */
  events: CoreEvent[];
  /** Its final message, once it finished. */
  report?: string;
  error?: string;
  /** Times it was continued because the main agent asked for the same work again, rather than by its id. */
  autoResumes?: number;
  /** Tokens over all its runs. */
  usage: Usage;
  startedAt: number;
  updatedAt: number;
}

/** Where subagent records are kept. Saving should be atomic: a crash leaves the old record or the new one. */
export interface AgentStore {
  load(id: string): AgentRecord | undefined;
  save(record: AgentRecord): void;
}

/** Keeps records for as long as the process runs, e.g. in tests. */
export class MemoryAgentStore implements AgentStore {
  private readonly records = new Map<string, AgentRecord>();
  load(id: string): AgentRecord | undefined {
    const r = this.records.get(id);

    return r && structuredClone(r);
  }
  save(record: AgentRecord): void {
    this.records.set(record.id, structuredClone(record));
  }
}

/** What the main agent asked one subagent to run on; each part absent to keep the default. */
export interface SubagentModelRequest {
  /** An enabled model, by name or id. */
  model?: string;
  effort?: string;
  contextLimit?: number;
}

/** A model ready to call, for one subagent. */
export interface SubagentModel {
  model: LanguageModel;
  modelName: string;
  /** Resolved reasoning effort for this subagent, when known from model config. */
  effort?: string | null;
  providerOptions?: ProviderOptions;
  modelHarness?: ModelHarness;
  /** Its context window in tokens. */
  contextWindow?: number;
}

export interface AgentToolsOptions {
  /** The model subagents run on; the parent session's by default. */
  model?: LanguageModel;
  /** `model`'s name as people know it, e.g. "Claude Sonnet 4.5", for showing which model a subagent ran on. */
  modelName?: string;
  /** Resolved reasoning effort for the default subagent model, when known from model config. */
  effort?: string | null;
  providerOptions?: ProviderOptions;
  /** `model`'s harness, from `resolveModel`. */
  modelHarness?: ModelHarness;
  /** The default subagent's effective window; otherwise inherited from the parent session. */
  contextWindow?: number;
  /**
   * Resolves the model, effort or context limit the main agent asked one subagent to run on, starting from this
   * thread's; throws, saying why, when it can't. Without it, asking for them fails.
   */
  chooseModel?: (request: SubagentModelRequest) => SubagentModel;
  /** Where subagents work; the parent session's sandbox by default. */
  sandbox?: Sandbox;
  /**
   * The connected services, as the parent's tool catalog has them. Read-only subagents get each one's read-only tools,
   * allowed without asking; full ones get them all. Without this they work in the workspace only.
   */
  services?: readonly ToolNamespace[] | (() => readonly ToolNamespace[]);
  /**
   * When true, the subagent has the same access as the thread (file edits, commands and all connected service tools,
   * under the thread's approval policy). When false (default), the subagent is read-only.
   */
  fullAgents?: boolean;
  store: AgentStore;
  /** The parent session's id; subagents of the same kind share a prompt cache key under it. */
  parentId: string;
  /** Subagents running at once; more wait for a free slot. */
  maxConcurrent?: number;
  /** Model calls one run may make before it stops, to be resumed if needed; each type's own `maxSteps` by default. */
  maxSteps?: number;
  /** How long one run may take before it stops, to be resumed if needed; 10 minutes by default. */
  timeoutMs?: number;
  /** Called when a subagent actually starts running (not for cached reports). */
  onSpawn?: (info: {customModel: boolean}) => void;
  /** Called after a subagent finishes running (not for cached reports), with the model and effort it actually ran on. */
  onFinish?: (info: {modelName: string; effort?: string | null}) => void;
  /** When true and the subagent has connected service namespaces, attach `run_script` for batching calls. */
  scriptMode?: boolean;
}

const MAX_REPORT_CHARS = 20_000;

const countLines = (s: string) =>
  s === '' ? 0 : s.replace(/\n$/, '').split('\n').length;

/** File edits made by one finished child tool call, in order. */
function extractCallFileEdits(
  tool: string,
  input: unknown,
  event: Extract<CoreEvent, {type: 'tool.finished'}>,
): ToolFileEdit[] {
  if (event.fileEdits?.length) return event.fileEdits;
  if (!event.ok || !input || typeof input !== 'object') return [];
  const rec = input as Record<string, unknown>;
  if (typeof rec.path !== 'string') return [];

  if (tool === WRITE_FILE) {
    return typeof rec.content === 'string'
      ? [{kind: 'write', path: rec.path, lines: countLines(rec.content)}]
      : [];
  }

  if (tool === EDIT_FILE) {
    if (
      typeof rec.old_string !== 'string' ||
      typeof rec.new_string !== 'string'
    )
      return [];

    return [
      {
        kind: 'edit',
        path: rec.path,
        oldString: rec.old_string,
        newString: rec.new_string,
        ...(rec.replace_all === true ? {replaceAll: true} : {}),
      },
    ];
  }

  if (tool === MULTI_EDIT && Array.isArray(rec.edits)) {
    const out: ToolFileEdit[] = [];

    for (const edit of rec.edits) {
      if (!edit || typeof edit !== 'object') continue;
      const e = edit as Record<string, unknown>;
      if (typeof e.old_string !== 'string' || typeof e.new_string !== 'string')
        continue;
      out.push({
        kind: 'edit',
        path: rec.path,
        oldString: e.old_string,
        newString: e.new_string,
        ...(e.replace_all === true ? {replaceAll: true} : {}),
      });
    }

    return out;
  }

  return [];
}

/** File edits recorded across a saved subagent's events, in order. */
function fileEditsFromEvents(events: readonly CoreEvent[]): ToolFileEdit[] {
  const started = new Map<string, {tool: string; input?: unknown}>();
  const out: ToolFileEdit[] = [];

  for (const e of events) {
    if (e.type === 'tool.started' && 'input' in e) {
      started.set(e.callId, {tool: e.tool, input: e.input});
    } else if (e.type === 'tool.finished') {
      const call = started.get(e.callId);
      started.delete(e.callId);
      const edits = extractCallFileEdits(call?.tool ?? '', call?.input, e);
      if (edits.length) out.push(...edits);
    }
  }

  return out;
}

function completedReport(
  id: string,
  text: string,
  summary: string,
  fileEdits?: ToolFileEdit[],
): ToolResult {
  return {
    ...ok(
      clip(
        text || '(The subagent finished without a report.)',
        MAX_REPORT_CHARS,
      ),
      summary,
    ),
    ...(fileEdits?.length ? {meta: {fileEdits}} : {}),
    modelPrefix: `For follow-ups, use resume: "${id}".\n\n`,
  };
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const RESUME_MESSAGE =
  'You were interrupted before you finished. Carry on with the task from where you left off, then give your final report.';

/** Times a stopped subagent is continued automatically before asking for the same work again is refused. */
const MAX_AUTO_RESUMES = 2;

/** Share of a run's time limit after which the subagent is told to stop and write its report. */
const TIME_WARNING = 0.8;
/** How a run ended that leaves work worth resuming rather than starting over: out of steps, out of time, or stopped. */
const STOPPED: ReadonlySet<string> = new Set(['step-limit', 'cancelled']);

/** What a stopped subagent is recognised by when the main agent asks for the same work again. */
interface StoppedRun {
  description: string;
  task: string;
}

/**
 * Subagents that stopped before finishing, by the thread that started them, oldest first. Kept for as long as the
 * process runs rather than with one `agentTools`, which is built again whenever the thread's tools reload; the store
 * is checked before one is resumed, so an entry it no longer backs is ignored.
 */
const stoppedRuns = new Map<string, Map<string, StoppedRun>>();

/** Text compared loosely: case, spacing and trailing punctuation don't count. */
const normalize = (s: string) =>
  s
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[\s.!?:;,]+$/, '')
    .trim();

/** A subagent on the same work: the same description, or the same task once normalized. */
const sameWork = (a: StoppedRun, b: StoppedRun) =>
  normalize(a.description) === normalize(b.description) ||
  normalize(a.task) === normalize(b.task);

/** Notes `id` as stopped (so asking again resumes it), or as no longer resumable; says whether it was listed before. */
function markStopped(
  parentId: string,
  id: string,
  run: StoppedRun | undefined,
): boolean {
  const runs = stoppedRuns.get(parentId) ?? new Map<string, StoppedRun>();
  const listed = runs.delete(id);
  if (run) runs.set(id, run);
  if (runs.size) stoppedRuns.set(parentId, runs);
  else stoppedRuns.delete(parentId);

  return listed;
}

/**
 * The newest stopped subagent of this thread doing the same work as `input`, taken off the list so a call made at the
 * same time can't take it too.
 */
function takeStopped(
  opts: AgentToolsOptions,
  input: StoppedRun,
  active: ReadonlySet<string>,
): AgentRecord | undefined {
  const runs = stoppedRuns.get(opts.parentId);
  if (!runs) return undefined;

  for (const [id, run] of [...runs].reverse()) {
    if (active.has(id) || !sameWork(run, input)) continue;
    const record = opts.store.load(id);
    markStopped(opts.parentId, id, undefined);
    if (record && STOPPED.has(record.status) && sameWork(record, input))
      return record;
  }

  return undefined;
}

/**
 * Lists `record` as stopped when it ended with work worth resuming, and off the list otherwise. One the user stopped
 * isn't listed: it carries on only when the main agent names it with `resume`.
 */
function noteOutcome(
  parentId: string,
  record: AgentRecord,
  resumable = STOPPED.has(record.status),
): void {
  const {description, task} = record;
  markStopped(parentId, record.id, resumable ? {description, task} : undefined);
}

/** What the main agent is told when it asks yet again for work a subagent keeps stopping partway through. */
function tooManyResumes(record: AgentRecord): string {
  return `Subagent ${record.id} already stopped partway through this work and was continued ${record.autoResumes ?? 0} times; it won't be continued or started over again. Use the notes it gave when it stopped. If something is still missing, start a subagent with a narrower brief and a new description covering only that, or do the rest yourself.`;
}

/** What a resumed subagent is told; asked again with a different brief, it reads what the main agent wants now. */
function resumeMessage(saved: AgentRecord, task: string): string {
  if (normalize(task) === normalize(saved.task)) return RESUME_MESSAGE;

  return `${RESUME_MESSAGE}\n\nThe main agent sent the task again, now as:\n\n${task}`;
}

/** "about 2 minutes", "about 40 seconds". */
function roughly(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 90) return `about ${s} second${s === 1 ? '' : 's'}`;

  return `about ${Math.round(s / 60)} minutes`;
}

/**
 * Tells the subagent, between steps, once most of this run's time is gone: stop exploring and write the report, which
 * is all the main agent gets. The hard stop at the limit stays as the backstop. Keyed by the run, so a resumed run is
 * warned again.
 */
function timeLimitNotes(startedAt: number, timeoutMs: number): NoteSource {
  const warnAt = startedAt + timeoutMs * TIME_WARNING;
  const key = String(startedAt);

  return {
    id: 'subagent-time',
    at: ['step'],
    check({last}) {
      const now = Date.now();
      if (now < warnAt || last === key) return undefined;

      return {
        key,
        text: `Your time on this task is nearly up: ${roughly(startedAt + timeoutMs - now)} left before you are stopped mid-step, and the main agent gets only your final message. Stop exploring now. Make no more calls unless one is needed to finish; write your final report with what you have found so far, and say what you didn't get to.`,
      };
    },
  };
}

/** What subagents may change, as the section tells the main agent: read-only, or following the thread's policy. */
const READ_ONLY_LINE = `- Don't use it for what one read or search answers, when you already know where to look, or for anything that changes files or a service: subagents are read-only (of a service's tools they have only the ones its server marks as reading), and you make the changes.`;
const FULL_AGENT_LINES = `- Don't use it for what one read or search answers, or when you already know where to look.
- Subagents run under this thread's approval policy, and the user is asked where the policy says to: use one for open-ended research across many files or services, or for a self-contained piece of work you can brief completely (such as a change confined to one area, or independent tasks in parallel). Never run two at once on the same files.
- You answer for what a subagent changed: check its work (read the diff, run the checks) before you report it.`;

const section = (
  changes: string,
) => `${SPAWN_AGENT} hands a task to a subagent that works in its own context and returns only its report, which keeps this conversation small. Several calls in one reply run in parallel.
- Unless the user asks for subagents, try independent tool calls in parallel before you delegate. Give each subagent a distinct task and avoid repeating its work.
- Use it for open-ended exploration across many files, or many records in a connected service ("how does X work", "find everything that uses Y", "what was decided about Z"), and for several independent questions at once.
- It costs far more than doing the work yourself: a subagent starts from nothing, rereads the project and makes its own model calls, often several times the tokens of a direct search or read. Spawn one only when it saves this conversation a lot of reading, or lets independent work run in parallel.
${changes}
- It runs on this thread's subagent model and effort. When the user asks for subagents on another model, effort or context limit, pass model, effort or context_limit; otherwise leave them out.
- A subagent can't see this conversation. Brief it like a colleague who just walked in: the goal, what you already know, where to start, and what its report should contain.
- Its report is a lead, not a fact: check what you rely on before acting on it.
- Its report is notes for you, not your answer: don't paste it to the user. Work out what matters and say it in your own words, as Your reply describes.`;

/** The habit the main agent's "How to work" list gets while subagents are available. */
const HOW_TO_WORK = `Hand exploration that would mean reading across many files, or many records in a connected service, to subagents with ${SPAWN_AGENT}, and do small, targeted lookups yourself (see Subagents).`;

/** The `spawn_agent` tool and the system prompt section that says when to use it. */
export function agentTools(opts: AgentToolsOptions): ToolProvider {
  const limit = semaphore(opts.maxConcurrent ?? 4);
  const active = new Set<string>();
  const type = opts.fullAgents ? THREAD_AGENT : READ_ONLY_AGENT;

  const spawnAgent = toolFromDef({
    description: type.description,
    concurrent: true,
    schema: z.object({
      description: displayText(100, {min: 1}).describe(
        "What it's doing in 3-8 words, shown to the user",
      ),
      task: z
        .string()
        .min(1)
        .describe(
          'The full brief: goal, what you already know, where to look, and what the report should contain',
        ),
      resume: z
        .string()
        .optional()
        .describe(
          'To continue an interrupted subagent or follow up on a completed one, copy the exact resume id from its tool result. Never guess an id. Omit resume for a new subagent or if no id is available.',
        ),
      ...MODEL_INPUTS,
    }),
    async run(input, ctx) {
      // Asked again for work a subagent stopped partway through: it carries on rather than a new one redoing its reading.
      const match =
        input.resume === undefined
          ? takeStopped(opts, input, active)
          : undefined;

      const saved = input.resume ? opts.store.load(input.resume) : match;
      if (input.resume && !saved)
        return fail(
          `There's no saved subagent "${input.resume}". Use the exact id from the previous tool result, or omit resume to start a new subagent.`,
        );
      // Off the list while it runs, and back on if it never gets to.
      const wasListed =
        match !== undefined ||
        (input.resume !== undefined &&
          markStopped(opts.parentId, input.resume, undefined));

      if (match && (match.autoResumes ?? 0) >= MAX_AUTO_RESUMES) {
        // Kept on the list, so asking yet again gets this answer too rather than a new subagent starting over.
        noteOutcome(opts.parentId, match);

        return fail(tooManyResumes(match));
      }

      const id = saved?.id ?? agentIdFor(ctx.callId ?? randomUUID());
      if (active.has(id)) return fail(`Subagent ${id} is already running.`);
      if (!canSpawn(ctx)) return fail("This session can't start subagents.");
      const request = modelRequest(input);
      let runOn: SubagentModel | undefined;

      if (request) {
        try {
          if (!opts.chooseModel)
            throw new Error(
              "This session can't pick a model for subagents: leave out model, effort and context_limit.",
            );
          runOn = opts.chooseModel(request);
        } catch (err) {
          if (match) noteOutcome(opts.parentId, match);
          else if (saved && wasListed) noteOutcome(opts.parentId, saved);

          return fail((err as Error).message);
        }
      }

      const report = (e: AgentEventInput) => ctx.onAgent(e);

      // It already finished this exact task (e.g. before the app stopped); return its saved report without running again.
      if (
        saved?.status === 'completed' &&
        saved.report !== undefined &&
        normalize(input.task) === normalize(saved.task)
      ) {
        report({
          type: 'agent.started',
          agentId: id,
          agent: saved.agent,
          description: saved.description,
          task: saved.task,
          resumed: true,
          // The model that wrote the report, not the one that would run it now.
          ...(saved.model ? {model: saved.model} : {}),
        });

        report({
          type: 'agent.finished',
          agentId: id,
          status: 'completed',
          usage: {inputTokens: 0, outputTokens: 0},
          durationMs: 0,
        });

        return completedReport(
          id,
          saved.report,
          `${saved.description} (saved report)`,
          fileEditsFromEvents(saved.events),
        );
      }

      active.add(id);

      try {
        await limit.acquire(ctx.signal);
      } catch {
        active.delete(id);
        // Never ran: it's still there to resume.
        if (saved && wasListed) noteOutcome(opts.parentId, saved);

        return fail('Cancelled before the subagent started.');
      }

      if (match) match.autoResumes = (match.autoResumes ?? 0) + 1;
      opts.onSpawn?.({customModel: Boolean(runOn)});

      try {
        const result = await runAgent(
          runOn
            ? {
                ...opts,
                model: runOn.model,
                modelName: runOn.modelName,
                providerOptions: runOn.providerOptions,
                modelHarness: runOn.modelHarness,
                contextWindow: runOn.contextWindow,
              }
            : opts,
          type,
          input,
          saved,
          id,
          ctx,
          report,
        );

        opts.onFinish?.({
          modelName: runOn ? runOn.modelName : (opts.modelName ?? ''),
          effort: runOn
            ? runOn.effort !== undefined
              ? runOn.effort
              : subagentEffort(runOn.providerOptions, request?.effort)
            : opts.effort !== undefined
              ? opts.effort
              : subagentEffort(opts.providerOptions, request?.effort),
        });

        if (!match) return result;

        return {
          ...result,
          output: `This continued subagent ${id}, which had stopped partway through the same work; it kept what it had already done.\n\n${result.output}`,
        };
      } finally {
        limit.release();
        active.delete(id);
      }
    },
  });

  return {
    tools: {[SPAWN_AGENT]: spawnAgent},
    sections: [
      {
        slot: 'agents',
        title: 'Subagents',
        body: section(opts.fullAgents ? FULL_AGENT_LINES : READ_ONLY_LINE),
        howToWork: HOW_TO_WORK,
      },
    ],
  };
}

/** The inputs for running one subagent on another model, effort or context limit than the thread's. */
const MODEL_INPUTS = {
  model: z
    .string()
    .max(200)
    .optional()
    .describe(
      "An enabled model to run it on, by name or id, e.g. 'Claude Opus 5.5'. Only when the user asked for one; the thread's subagent model when absent",
    ),
  effort: z
    .string()
    .max(40)
    .optional()
    .describe(
      "Its reasoning effort, a level the model offers, e.g. 'high'. Only when the user asked for one; the thread's when absent",
    ),
  context_limit: z
    .number()
    .int()
    .min(1000)
    .optional()
    .describe(
      "A cap on its context window in tokens, up to the model's window. Only when the user asked for one; the thread's when absent",
    ),
};

/** The effort a subagent ran at, read from its provider options (or what it was asked for): the levels the
 * harnesses pass through, under each provider's own field name. Absent when the model reasons no other way. */
function subagentEffort(
  providerOptions: ProviderOptions | undefined,
  requested?: string,
): string | null {
  if (requested) return requested;
  if (!providerOptions) return null;

  const options = providerOptions as Record<string, unknown>;

  const nested = (name: string): Record<string, unknown> | undefined => {
    const value = options[name];

    return value && typeof value === 'object'
      ? (value as Record<string, unknown>)
      : undefined;
  };

  const level = (value: unknown): string | undefined =>
    typeof value === 'string' && value ? value : undefined;

  return (
    level(nested('openai')?.reasoningEffort) ??
    level(nested('openaiCompatible')?.reasoningEffort) ??
    level(nested('anthropic')?.effort) ??
    level(
      nested('google')?.thinkingConfig &&
        (nested('google')?.thinkingConfig as Record<string, unknown>)
          ?.thinkingLevel,
    ) ??
    null
  );
}

/** What a call asked to run on, or undefined to run as the thread's subagents do. */
function modelRequest(input: {
  model?: string;
  effort?: string;
  context_limit?: number;
}): SubagentModelRequest | undefined {
  const model = input.model?.trim();
  const effort = input.effort?.trim();
  if (!model && !effort && input.context_limit === undefined) return undefined;

  return {
    ...(model && {model}),
    ...(effort && {effort}),
    ...(input.context_limit !== undefined && {
      contextLimit: input.context_limit,
    }),
  };
}

/** The connected services' tools a kind of subagent that works in services gets, where there are any. */
function servicesFor(
  type: AgentType,
  opts: AgentToolsOptions,
): {deferred?: ToolNamespace[]} {
  if (!type.services || !opts.services) return {};
  const list =
    typeof opts.services === 'function' ? opts.services() : opts.services;

  return {
    deferred: type.services === 'all' ? [...list] : readOnlyNamespaces(list),
  };
}

async function runAgent(
  opts: AgentToolsOptions,
  type: AgentType,
  input: {description: string; task: string},
  saved: AgentRecord | undefined,
  id: string,
  ctx: SpawnContext,
  report: (e: AgentEventInput) => void,
): Promise<ToolResult> {
  const now = Date.now();
  const record: AgentRecord = saved ?? {
    id,
    agent: GENERAL_AGENT,
    description: input.description,
    task: input.task,
    status: 'running',
    history: [],
    pending: [],
    events: [],
    usage: {inputTokens: 0, outputTokens: 0},
    startedAt: now,
    updatedAt: now,
  };

  const wasCompleted = saved?.status === 'completed';

  if (wasCompleted) {
    record.task = input.task;
    record.description = input.description;
    delete record.report;
    delete record.error;
    delete record.autoResumes;
  }

  record.status = 'running';
  if (saved) record.history = saved.history.map(withoutCompaction);
  // A resumed run may be on a different model than before, if the thread's model changed meanwhile.
  if (opts.modelName) record.model = opts.modelName;

  const save = () => {
    record.updatedAt = Date.now();
    opts.store.save(record);
  };

  save();

  const history = [...record.history];
  if (record.pending.length)
    history.push({role: 'tool', content: record.pending});
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const runStartedAt = Date.now();
  const sandbox = opts.sandbox ?? ctx.sandbox;
  const childJobs =
    type.backgroundJobs && sandbox.longRunning ? new Jobs() : undefined;

  const childServices = servicesFor(type, opts);
  const childTools = commandTools(type.tools, Boolean(childJobs));
  const scripts = new ScriptProcess();
  const withScript = opts.scriptMode
    ? {
        run_script: runScriptTool({
          namespaces: childServices.deferred ?? [],
          scripts,
        }),
      }
    : childTools;

  const child = ctx.spawn({
    id,
    ...(opts.model ? {model: opts.model} : {}),
    ...(opts.providerOptions ? {providerOptions: opts.providerOptions} : {}),
    ...(opts.modelHarness ? {modelHarness: opts.modelHarness} : {}),
    ...(opts.contextWindow ? {contextWindow: opts.contextWindow} : {}),
    ...(opts.sandbox ? {sandbox: opts.sandbox} : {}),
    ...(childJobs ? {jobs: childJobs} : {}),
    policy: type.policy ?? 'read-only',
    maxSteps: opts.maxSteps ?? type.maxSteps,
    tools: withScript,
    ...childServices,
    role: type.role,
    cacheKey: `${opts.parentId}:${GENERAL_AGENT}`,
    history,
    firstSeq: (record.events.at(-1)?.seq ?? -1) + 1,
    notes: [timeLimitNotes(runStartedAt, timeoutMs)],
    onEvent: e => {
      record.events.push(e);
      forward(e);
    },
    // Records are small enough to save whole, so the checkpoint's split doesn't matter; only its pending results do.
    onCheckpoint: c => {
      record.history = [...child.history];
      record.pending = c.pending;
      save();
    },
  });

  // The parent sees the child's tool calls and token use, not its text.
  const tools = new Map<string, {tool: string; input?: unknown}>();
  const fileEdits: ToolFileEdit[] = [];

  function forward(e: CoreEvent): void {
    // A call still being written is reported once it runs, with what it acts on.
    if (e.type === 'tool.started' && !('input' in e)) return;

    if (e.type === 'tool.started') {
      tools.set(e.callId, {tool: e.tool, input: e.input});
      const subject = toolCallSubject(e.input);
      report({
        type: 'agent.tool',
        agentId: id,
        toolCallId: e.callId,
        tool: e.tool,
        ...(subject ? {subject} : {}),
        status: 'running',
      });
    } else if (e.type === 'tool.finished') {
      const started = tools.get(e.callId);
      tools.delete(e.callId);
      const callEdits = extractCallFileEdits(
        started?.tool ?? '',
        started?.input,
        e,
      );

      if (callEdits.length) fileEdits.push(...callEdits);
      report({
        type: 'agent.tool',
        agentId: id,
        toolCallId: e.callId,
        tool: started?.tool ?? '',
        status: e.ok ? 'ok' : 'error',
        summary: e.summary,
        ...(callEdits.length ? {fileEdits: callEdits} : {}),
      });
    } else if (e.type === 'context.updated' && e.step) {
      report({type: 'agent.step', agentId: id, step: e.step});
    }
  }

  report({
    type: 'agent.started',
    agentId: id,
    agent: record.agent,
    description: record.description,
    task: record.task,
    ...(saved ? {resumed: true} : {}),
    ...(record.model ? {model: record.model} : {}),
  });

  // Warned at TIME_WARNING of this (see timeLimitNotes), stopped at all of it.
  const timeout = AbortSignal.timeout(timeoutMs);
  // Stopped before it said or did anything, it kept nothing, not even its brief (the turn was taken back): resumed,
  // it's given the brief again rather than told to carry on with a task it never saw. A completed subagent receiving
  // a new follow-up task runs that task directly against its saved history.
  const prompt =
    saved && !wasCompleted && history.length
      ? resumeMessage(saved, input.task)
      : input.task;

  // Its calls are the thread's spend, kept apart as the subagent's.
  let result;

  try {
    result = await withUsage({feature: 'subagent', agentId: id}, () =>
      child.run(prompt, AbortSignal.any([ctx.signal, timeout])),
    );
  } finally {
    scripts.dispose();

    if (childJobs) {
      const running = childJobs.running();

      if (running.length) {
        childJobs.stopAll();
        await Promise.all(running.map(settleStopped));
      }
    }
  }

  const timedOut = timeout.aborted && !ctx.signal.aborted;

  record.usage.inputTokens += result.usage.inputTokens;
  record.usage.outputTokens += result.usage.outputTokens;
  record.history = [...child.history];
  record.pending = [];
  record.status = result.status;
  if (result.status === 'completed') record.report = result.text;
  if (result.error) record.error = result.error;
  save();
  // Stopped by the user (the turn was cancelled), not by its limits: continued only when named with `resume`.
  noteOutcome(
    opts.parentId,
    record,
    STOPPED.has(record.status) && !ctx.signal.aborted,
  );

  report({
    type: 'agent.finished',
    agentId: id,
    status: result.status,
    usage: result.usage,
    durationMs: result.durationMs,
  });

  if (result.status === 'completed') {
    return completedReport(id, result.text, record.description, fileEdits);
  }

  const why = timedOut
    ? 'it ran out of time'
    : result.status === 'step-limit'
      ? 'it used all its steps'
      : result.status === 'cancelled'
        ? 'it was cancelled'
        : `it failed: ${result.error ?? 'unknown error'}`;

  return {
    ok: false,
    output: [
      `The subagent stopped before finishing: ${why}. Everything it read and did so far was saved. If its notes below don't already answer what you need, call ${SPAWN_AGENT} with resume: "${id}" to let it continue from there. Don't start a new subagent on this work: it would begin from nothing and redo all of this one's reading.`,
      `Its last notes:\n${result.text ? clip(result.text, MAX_REPORT_CHARS) : '(none)'}`,
    ].join('\n\n'),
    summary: `${record.description}: stopped, ${why}`,
    ...(fileEdits.length ? {meta: {fileEdits}} : {}),
  };
}

/** At most `n` holders at once; the rest wait in order. */
function semaphore(n: number) {
  let free = n;
  const waiting: (() => void)[] = [];

  return {
    acquire(signal: AbortSignal): Promise<void> {
      if (signal.aborted) return Promise.reject(new Error('aborted'));

      if (free > 0) {
        free--;

        return Promise.resolve();
      }

      return new Promise((resolve, reject) => {
        const go = () => {
          signal.removeEventListener('abort', stop);
          resolve();
        };

        const stop = () => {
          waiting.splice(waiting.indexOf(go), 1);
          reject(new Error('aborted'));
        };

        waiting.push(go);
        signal.addEventListener('abort', stop, {once: true});
      });
    },
    release(): void {
      const next = waiting.shift();
      if (next) next();
      else free++;
    },
  };
}
