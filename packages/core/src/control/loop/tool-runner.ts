import type {CoreEventInput, Usage} from '@n8n-werk/protocol';
import type {ToolResultPart} from 'ai';

import type {Jobs} from '../../execution/jobs.ts';
import {spillLargeOutput} from '../../execution/tool-output.ts';
import {
  type ModelInputs,
  toolImageOutput,
} from '../../intelligence/attachments.ts';
import {DEFAULT_MODEL_INPUTS, OUTPUT, PART} from '../../shared/constants.ts';
import {errorMessage} from '../../shared/errors.ts';
import type {ToolResultMeta} from '../../shared/tool-result.ts';
import type {HistoryAccess} from '../capabilities/history-tool.ts';
import {
  fail,
  type SpawnContext,
  type ToolImage,
  type ToolResult,
} from '../capabilities/tools/define-tool.ts';
import {fileKey} from '../capabilities/tools/file-queue.ts';
import type {Tools} from '../capabilities/tools/registry.ts';
import {type ApprovalFlow, PausedError} from '../policy/approval-flow.ts';
import type {ReviewProfile} from '../review-profile.ts';
import {chain, type Middleware, type ToolCallInfo} from './middleware.ts';
import type {ChildOptions, ChildRun} from './types.ts';

/** Cap on tool output copied into events, so large reads don't flood clients. */
const MAX_EVENT_OUTPUT = 50_000;

/** Most calls from one model reply that run at the same time. */
const MAX_PARALLEL_CALLS = 8;

/** Window to coalesce rapid parallel tool checkpoints before flushing to disk/DB. */
const CHECKPOINT_COALESCE_MS = 250;

/** A call the model made, waiting to run. */
export interface PendingCall {
  toolCallId: string;
  /** Boxy's name for the tool. */
  toolName: string;
  /** The name the model called it by, when the model harness renamed it. */
  modelToolName?: string;
  input: unknown;
  error?: string;
  /** The transcript shows it already: the turn was taken over with this call still to run. */
  shown?: true;
}

/** The session options running tools reads. */
interface ToolRunnerOptions {
  middleware?: Middleware[];
  reviewProfile?: ReviewProfile;
  modelInputs?: ModelInputs;
  saveImage?: (image: ToolImage) => Promise<{id: string; mediaType: string}>;
  sandbox: SpawnContext['sandbox'];
  approvalScope?: string;
}

export interface ToolRunnerHost {
  readonly id: string;
  readonly opts: ToolRunnerOptions;
  readonly approvals: ApprovalFlow;
  tools(): Tools;
  jobs(): Jobs | undefined;
  history?(): HistoryAccess | undefined;
  scriptState?(): Record<string, unknown> | undefined;
  bgScripts?(): SpawnContext['bgScripts'];
  bgSignal?(): AbortSignal | undefined;
  /** The active foreground turn's abort signal, or undefined when no turn is running. */
  turnSignal?(): AbortSignal | undefined;
  onBgScript?(
    state: 'start' | 'end' | 'ask' | 'askEnd',
    stop: () => void,
  ): void;
  /** Whether the user steered the turn with a message the agent hasn't read yet. */
  steered(): boolean;
  emit(event: CoreEventInput): void;
  checkpoint(pending: readonly ToolResultPart[]): void;
  /** Resolves once what was reported so far is saved. */
  saved(): Promise<void>;
  spawn(opts: ChildOptions): ChildRun;
}

/** Runs a model reply's tool calls for a session: approval, middleware, the tool itself, and its result as history keeps it. */
export class ToolRunner {
  private activeFlush: (() => void) | undefined;

  /** The calls the transcript shows as started. */
  readonly shown = new Set<string>();

  constructor(private readonly host: ToolRunnerHost) {}

  /** Flushes any coalesced tool checkpoint immediately (e.g. before app shutdown). */
  flushCheckpoint(): void {
    this.activeFlush?.();
  }

  /**
   * Runs a model reply's calls, adding each result to `pending` (and checkpointing) as it comes in. Consecutive calls to
   * tools that allow it run at the same time - stopping before any call whose target file path overlaps a write in the
   * current batch - while the rest run one by one so approvals and conflicting writes stay ordered.
   */
  async runTools(
    calls: PendingCall[],
    signal: AbortSignal,
    usage: Usage,
    pending: ToolResultPart[],
  ): Promise<ReadonlyMap<string, ToolResultMeta>> {
    const metas = new Map<string, ToolResultMeta>();

    const runOne = async (call: PendingCall, onDone: () => void) => {
      const {part, meta} = await this.runTool(call, signal, usage);
      if (meta) metas.set(call.toolCallId, meta);
      pending.push(part);
      onDone();
    };

    let i = 0;

    while (i < calls.length) {
      await this.host.saved();
      let end = i;
      const batchWrites = new Set<string>();
      const batchPaths = new Set<string>();
      let batchHasWrite = false;
      let batchHasBroadRead = false;

      while (end < calls.length && end - i < MAX_PARALLEL_CALLS) {
        const info = this.concurrencyInfo(calls[end]!);
        if (!info.concurrent) break;
        if (
          info.writes &&
          (batchHasBroadRead || info.paths.some(p => batchPaths.has(p)))
        )
          break;
        if (
          !info.writes &&
          batchHasWrite &&
          (info.broad || info.paths.some(p => batchWrites.has(p)))
        )
          break;

        if (info.writes) {
          batchHasWrite = true;
          for (const p of info.paths) batchWrites.add(p);
        } else if (info.broad) {
          batchHasBroadRead = true;
        }

        for (const p of info.paths) batchPaths.add(p);
        end++;
      }

      if (end === i) {
        await runOne(calls[i]!, () => this.host.checkpoint(pending));
        i++;
        continue;
      }

      // Coalesce rapid completions within a parallel batch to avoid O(K^2) checkpoint
      // serialization and per-tool fsync/DB transactions while preserving crash recovery
      // for long-running sibling tools.
      let dirty = false;
      let coalesceTimer: ReturnType<typeof setTimeout> | undefined;
      let hasCheckpointError = false;
      let checkpointError: unknown;

      const flushCheckpoint = () => {
        if (coalesceTimer) {
          clearTimeout(coalesceTimer);
          coalesceTimer = undefined;
        }

        if (!dirty) return;
        dirty = false;
        this.host.checkpoint(pending);
      };

      const flushFromTimer = () => {
        try {
          flushCheckpoint();
        } catch (err) {
          if (!hasCheckpointError) {
            hasCheckpointError = true;
            checkpointError = err;
          }
        }
      };

      const scheduleCheckpoint = () => {
        dirty = true;

        if (!coalesceTimer) {
          coalesceTimer = setTimeout(flushFromTimer, CHECKPOINT_COALESCE_MS);
          coalesceTimer.unref?.();
        }
      };

      this.activeFlush = flushCheckpoint;
      let settled: PromiseSettledResult<void>[];

      try {
        settled = await Promise.allSettled(
          calls.slice(i, end).map(call => runOne(call, scheduleCheckpoint)),
        );
      } finally {
        this.activeFlush = undefined;
        flushCheckpoint();
      }

      const failed = settled.find(
        (s): s is PromiseRejectedResult => s.status === 'rejected',
      );

      if (failed) throw failed.reason;
      if (hasCheckpointError) throw checkpointError;
      i = end;
    }

    return metas;
  }

  private tool(name: string) {
    const tools = this.host.tools();

    return Object.hasOwn(tools, name) ? tools[name] : undefined;
  }

  private concurrencyInfo(call: PendingCall): {
    concurrent: boolean;
    writes: boolean;
    broad: boolean;
    paths: string[];
  } {
    const none = {concurrent: false, writes: false, broad: false, paths: []};
    const def = this.tool(call.toolName);
    const rule = def?.policy.concurrent;
    if (!def || !rule || call.error) return none;
    const parsed = def.spec.parse(call.input);

    if (typeof rule === 'function') {
      if (!parsed.ok) return none;

      try {
        if (
          !rule(parsed.input, {
            policy: this.host.approvals.policy,
            ...(this.host.approvals.parentPolicy && {
              parentPolicy: this.host.approvals.parentPolicy,
            }),
            workspace: this.host.opts.sandbox,
          })
        )
          return none;
      } catch {
        return none;
      }
    }

    // A call that will ask to reach outside the workspace runs alone, so its question is asked on its own.
    if (parsed.ok && this.host.approvals.outsidePaths(def, parsed.input).length)
      return none;

    const writes = Boolean(def.policy.writes);
    const rawPaths =
      parsed.ok && def.policy.paths ? def.policy.paths(parsed.input) : [];

    const paths = rawPaths.map(p => fileKey(this.host.opts.sandbox, p));

    // A write without explicit target paths can't be safely checked for overlap.
    if (writes && paths.length === 0) return none;

    return {
      concurrent: true,
      writes,
      broad: !writes && Boolean(def.policy.paths && !def.spec.files),
      paths,
    };
  }

  private async runTool(
    call: PendingCall,
    signal: AbortSignal,
    usage: Usage,
  ): Promise<{part: ToolResultPart; meta?: ToolResultMeta}> {
    const {toolCallId, toolName} = call;
    const def = this.tool(toolName);
    const emit = (event: CoreEventInput) => this.host.emit(event);
    const reply = (
      output: ToolResultPart['output'],
      meta?: ToolResultMeta,
    ): {part: ToolResultPart; meta?: ToolResultMeta} => ({
      part: {
        type: PART.toolResult,
        toolCallId,
        // History keeps the model's name, so its calls and results match on the next request.
        toolName: call.modelToolName ?? toolName,
        output,
      },
      ...(meta ? {meta} : {}),
    });

    let timing: {startedAt: number; finishedAt: number} | undefined;
    let midRunDenied = false;

    const finish = async (
      r: ToolResult,
    ): Promise<{part: ToolResultPart; meta?: ToolResultMeta}> => {
      const spilled = await spillLargeOutput(r.output, {
        // Parallel subagents and concurrent CLI runs can reuse a call id. Give each spill its own file.
        id: undefined,
        ...r.meta?.spill,
        toolOutputFiles: this.host.opts.sandbox.toolOutputFiles,
      });

      const finalResult = spilled === r.output ? r : {...r, output: spilled};
      const output =
        finalResult.output.length > MAX_EVENT_OUTPUT
          ? `${finalResult.output.slice(0, MAX_EVENT_OUTPUT)}\n[truncated]`
          : finalResult.output;

      const denied =
        Boolean(finalResult.meta?.denied) ||
        (!finalResult.ok && midRunDenied && toolName !== 'run_script');

      emit({
        type: 'tool.finished',
        callId: toolCallId,
        ...timing,
        ok: finalResult.ok,
        ...(denied ? {denied: true} : {}),
        summary: finalResult.summary,
        output,
        ...(finalResult.meta?.exitCode !== undefined && {
          exitCode: finalResult.meta.exitCode,
        }),
        ...(finalResult.meta?.fileEdits?.length
          ? {fileEdits: finalResult.meta.fileEdits}
          : {}),
        ...(finalResult.meta?.scriptSteps?.length
          ? {scriptSteps: finalResult.meta.scriptSteps}
          : {}),
        ...(finalResult.meta?.scriptTelemetry
          ? {scriptTelemetry: finalResult.meta.scriptTelemetry}
          : {}),
        ...(finalResult.meta?.memoryProposal && {
          memoryProposal: finalResult.meta.memoryProposal,
        }),
      });

      const result = reply(
        await this.toolOutput(finalResult),
        finalResult.meta,
      );

      // Save the decision with this result. The tool catalog can change between turns.
      const isReadOnly =
        r.ok &&
        !r.images?.length &&
        !r.meta?.fileEdits?.length &&
        !def?.policy.writes &&
        (def?.policy.readOnly || r.meta?.readOnly);

      // Only copy script steps whose subject was already visible to the model in its
      // own tool call input or the script's returned output — never surface dynamic
      // commands or paths derived from unread file contents out of internal ToolResultMeta.
      const modelVisibleInput =
        typeof call.input === 'string'
          ? call.input
          : call.input &&
              typeof call.input === 'object' &&
              'code' in call.input &&
              typeof (call.input as Record<string, unknown>).code === 'string'
            ? ((call.input as Record<string, unknown>).code as string)
            : JSON.stringify(call.input ?? '');

      const modelVisibleOutput = finalResult.output;

      const ledgerSteps = finalResult.meta?.scriptSteps
        ?.filter(
          s =>
            (s.tool === 'read_file' ||
              s.tool === 'write_file' ||
              s.tool === 'edit_file' ||
              s.tool === 'multi_edit' ||
              s.tool === 'run_command') &&
            isSubjectVisible(s.subject, modelVisibleInput, modelVisibleOutput),
        )
        .map(s => ({
          tool: s.tool,
          subject: s.subject,
          status: s.status,
          ...(s.exitCode !== undefined ? {exitCode: s.exitCode} : {}),
        }));

      if (isReadOnly || ledgerSteps?.length) {
        result.part.providerOptions = {
          rokura: {
            ...(isReadOnly ? {readOnly: true} : {}),
            ...(ledgerSteps?.length ? {scriptSteps: ledgerSteps} : {}),
          },
        };
      }

      return result;
    };

    const shown = call.error ? undefined : def?.policy.display?.(call.input);
    const displayTool = shown?.tool ?? toolName;
    this.shown.add(toolCallId);
    if (!call.shown)
      emit({
        type: 'tool.started',
        callId: toolCallId,
        tool: displayTool,
        ...(displayTool !== toolName ? {via: toolName} : {}),
        at: Date.now(),
        input: shown ? shown.input : call.input,
      });

    if (!def) return finish(fail(`Unknown tool "${toolName}"`));
    if (call.error) return finish(fail(`Invalid arguments: ${call.error}`));

    const parsed = def.spec.parse(call.input);
    if (!parsed.ok) return finish(fail(`Invalid arguments: ${parsed.error}`));
    const {input} = parsed;
    const jobs = this.host.jobs();
    const history = this.host.history?.();
    const scriptState = this.host.scriptState?.();
    const bgScripts = this.host.bgScripts?.();
    const bgSignal = this.host.bgSignal?.();
    let activeBgStop: (() => void) | undefined;
    const onBgScript = this.host.onBgScript
      ? (state: 'start' | 'end' | 'ask' | 'askEnd', stop: () => void) => {
          if (state === 'start') activeBgStop = stop;
          this.host.onBgScript?.(state, stop);
        }
      : undefined;

    const admitBg = <T>(fn: () => T): T => {
      if (!activeBgStop) return fn();
      this.host.onBgScript?.('ask', activeBgStop);

      try {
        return fn();
      } finally {
        this.host.onBgScript?.('askEnd', activeBgStop);
      }
    };

    const isLateBg = () =>
      Boolean(activeBgStop) && this.host.turnSignal?.() !== signal;

    // Approval and running get different contexts: deciding never touches the sandbox's write side, and running never
    // sees the policy.
    const runCtx: SpawnContext = {
      sandbox: this.host.opts.sandbox,
      reviewProfile: this.host.opts.reviewProfile,
      signal,
      callId: toolCallId,
      ...(jobs && {jobs}),
      ...(history && {history}),
      ...(scriptState && {scriptState}),
      ...(bgScripts && {bgScripts}),
      ...(bgSignal && {bgSignal}),
      ...(onBgScript && {onBgScript}),
      ...(this.host.approvals.parentPolicy && {subagent: true}),
      askApproval: async (gate, opts) => {
        const resolveNoRemember =
          gate.action.kind === 'external'
            ? () => Boolean(gate.noRemember) || isLateBg()
            : undefined;

        const effectiveGate =
          resolveNoRemember?.() && !gate.noRemember
            ? {...gate, noRemember: true}
            : gate;

        const decision = await this.host.approvals.request(
          effectiveGate,
          toolCallId,
          opts?.signal ?? signal,
          false,
          opts?.onWait,
          activeBgStop ? admitBg : undefined,
          Boolean(activeBgStop),
          resolveNoRemember,
        );

        if (!decision.approved) midRunDenied = true;

        return decision;
      },
      authorizeTool: (nestedDef, nestedInput, nestedToolName, opts) =>
        this.host.approvals.authorize(
          nestedDef,
          nestedInput,
          {
            sessionId: this.host.id,
            callId: toolCallId,
            toolName: nestedToolName,
            input: nestedInput,
            signal: opts?.signal ?? signal,
          },
          true,
          opts?.onWait,
          isLateBg,
          activeBgStop ? admitBg : undefined,
          Boolean(activeBgStop),
        ),
      approvalScope: this.host.opts.approvalScope ?? this.host.id,
      steered: () => this.host.steered(),
      onOutput: chunk => emit({type: 'tool.output', callId: toolCallId, chunk}),
      spawn: child => this.host.spawn(child),
      onAgent: event => {
        // A subagent's tokens are part of what this turn cost.
        if (event.type === 'agent.step') {
          usage.inputTokens += event.step.inputTokens;
          usage.outputTokens += event.step.outputTokens;
        }

        emit({...event, callId: toolCallId});
      },
    };

    const info: ToolCallInfo = {
      sessionId: this.host.id,
      callId: toolCallId,
      toolName,
      input,
      signal,
    };

    try {
      const auth = await this.host.approvals.authorize(def, input, info);

      if ('refused' in auth) {
        emit({
          type: 'tool.finished',
          callId: toolCallId,
          ok: false,
          denied: true,
          summary: auth.refused.summary,
        });

        return reply({
          type: OUTPUT.executionDenied,
          reason: auth.refused.reason,
        });
      }

      if (auth.approved) runCtx.approved = auth.approved;
      // That the user said yes is saved before the tool starts, so a crash can't make it look as if it never ran.
      await this.host.saved();
      signal.throwIfAborted();

      return finish(
        await chain(
          this.host.opts.middleware ?? [],
          m => m.tool,
          info,
          async () => {
            const startedAt = Date.now();

            try {
              return await def.run(input, runCtx);
            } finally {
              timing = {startedAt, finishedAt: Math.max(startedAt, Date.now())};
            }
          },
        ),
      );
    } catch (err) {
      if (signal.aborted || err instanceof PausedError) throw err;

      return finish(fail(errorMessage(err)));
    }
  }

  /**
   * A tool's result as history keeps it. Its images are stored like attachments, so the history holds a reference to
   * each rather than its bytes; a model that doesn't take images, or a session that can't store them, gets a note.
   */
  private async toolOutput(r: ToolResult): Promise<ToolResultPart['output']> {
    const output = (r.modelPrefix ?? '') + r.output;
    const images = r.images ?? [];
    if (!images.length) return {type: OUTPUT.text, value: output};
    const save = this.host.opts.saveImage;
    const inputs = this.host.opts.modelInputs ?? DEFAULT_MODEL_INPUTS;
    const note = (why: string) => ({
      type: OUTPUT.text,
      value: `${output}\n\n[${images.length === 1 ? 'An image' : `${images.length} images`} left out: ${why}.]`,
    });

    if (!inputs.image) return note("this model doesn't take images");
    if (!save) return note("this thread can't show images");

    try {
      const saved = await Promise.all(images.map(image => save(image)));

      return toolImageOutput(output, saved);
    } catch (err) {
      return note(`it couldn't be stored (${errorMessage(err)})`);
    }
  }
}

/**
 * Checks whether a `run_script` trace subject was already visible to the model in its
 * own call input or the script's returned output. Handles subjects clipped by `traced()`
 * (trailing `…` at >=64 chars) and escaped JS/JSON string forms.
 */
function isSubjectVisible(
  subject: string,
  input: string,
  output: string,
): boolean {
  if (!subject) return false;
  const unclipped =
    subject.length >= 64 && subject.endsWith('…')
      ? subject.slice(0, -1)
      : subject;

  const candidates = [
    unclipped,
    JSON.stringify(unclipped).slice(1, -1),
    unclipped
      .replace(/\\/g, '\\\\')
      .replace(/'/g, "\\'")
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t'),
  ];

  return candidates.some(c => input.includes(c) || output.includes(c));
}
