import type {
  AgentEventInput,
  ApprovalPolicy,
  PendingAction,
} from '@n8n-werk/protocol';
import type {FlexibleSchema} from 'ai';
import {toJSONSchema, type z} from 'zod';

import type {Jobs} from '../../../execution/jobs.ts';
import type {Sandbox, WorkspaceView} from '../../../execution/sandbox.ts';
import type {ToolSpec, ToolSpecs} from '../../../intelligence/tool-view.ts';
import type {ToolResult} from '../../../shared/tool-result.ts';
import type {Spawn} from '../../loop/types.ts';
import type {Authorization} from '../../policy/approval-flow.ts';
import type {Decision} from '../../policy/approval-policy.ts';
import type {ReviewProfile} from '../../review-profile.ts';
import type {HistoryAccess} from '../history-tool.ts';
import type {BgScriptRecord} from './run-script.ts';

/**
 * What a tool's approval check gets: the policy and a read-only look at the workspace. It decides; it can't write files
 * or run commands.
 */
export interface PolicyContext {
  policy: ApprovalPolicy;
  /**
   * For a subagent, the policy of the thread that started it. A read-only subagent's reads are asked about only when
   * the parent would ask about them.
   */
  parentPolicy?: ApprovalPolicy;
  workspace: WorkspaceView;
  signal: AbortSignal;
  /**
   * The change to the app the user was already asked about for this call, before the turn was left to wait for them. It
   * goes on as they saw it: put together again it could be another one, e.g. a bot with another face.
   */
  shown?: PendingAction;
}

/** What running a tool gets: the sandbox to act in, but never the policy. Approval has already happened. */
export interface RunContext {
  sandbox: Sandbox;
  reviewProfile?: ReviewProfile;
  signal: AbortSignal;
  onOutput: (chunk: string) => void;
  /** The model's id for this call. */
  callId?: string;
  /** The action the user approved for this call, possibly changed from the one the tool asked about. */
  approved?: PendingAction;
  /** The thread's background commands; absent where commands can't outlive their call (read-only subagents, cloud sandboxes). */
  jobs?: Jobs;
  /** Whether the user steered the turn with a message the agent hasn't read yet. */
  steered?: () => boolean;
  /** True when running inside a subagent rather than the main thread. */
  subagent?: boolean;
  /** Asks the user to approve a runtime gate (e.g. MCP sign-in after a 401); bubbles to the parent in subagents. */
  askApproval?: (
    gate: Gate,
    opts?: ApprovalWaitOptions,
  ) => Promise<{approved: boolean; note?: string}>;
  /** Runs the session's full approval pipeline for a nested tool call (e.g. inside `run_script`). */
  authorizeTool?: (
    def: Tool,
    input: unknown,
    toolName: string,
    opts?: ApprovalWaitOptions,
  ) => Promise<Authorization>;
  /** Stable id of the top-level thread that owns the approval UI, shared across its subagents. */
  approvalScope?: string;
  /** Access to this thread's raw history (and optional cross-thread reader) for `run_script`'s `history.*` API. */
  history?: HistoryAccess;
  /** Session-owned `run_script` heap (`state`) shared across `reloadTools()` in this session. */
  scriptState?: Record<string, unknown>;
  /** Session-owned `run_script` background script registry shared across `reloadTools()` in this session. */
  bgScripts?: Map<string, BgScriptRecord>;
  /** Aborts background scripts launched by this session when fired (e.g. thread access narrowed). */
  bgSignal?: AbortSignal;
  /** Notifies the host when a background `run_script` starts or finishes so ownership and eviction stay aligned. */
  onBgScript?: (
    state: 'start' | 'end' | 'ask' | 'askEnd',
    stop: () => void,
  ) => void;
}

/**
 * A run context that can start child runs, for tools whose execution is another loop (subagents). The session passes
 * one when it can spawn; such tools check for it with `canSpawn`.
 */
export interface SpawnContext extends RunContext {
  /** Starts a child run on the same engine. */
  spawn: Spawn;
  /** Reports the progress of a subagent this call runs; the session ties it to the call. */
  onAgent: (event: AgentEventInput) => void;
}

export const canSpawn = (ctx: RunContext): ctx is SpawnContext =>
  typeof (ctx as Partial<SpawnContext>).spawn === 'function';

interface ApprovalWaitOptions {
  /** Cancels this specific approval wait (e.g. when a background script is stopped via `bg.stop()`). */
  signal?: AbortSignal;
  /** Wraps only the user-facing approval wait, keeping automatic policy checks on the caller's execution budget. */
  onWait?: <T>(wait: () => Promise<T>) => Promise<T>;
}

export interface Gate {
  decision: Decision;
  action: PendingAction;
  /** With a "deny" decision: why the policy refuses it, told to the model in place of the generic reason. */
  refusal?: string;
  /** The call only reads, by its source's own account; lets middleware tell reads from changes, even through the catalog. */
  readOnly?: boolean;
  /** Accepts a version of `action` the user changed before approving, or throws why it can't be used. Without it, changes are ignored. */
  revise?: (revised: PendingAction) => PendingAction;
  /** A one-time approval: do not use or save an "Always allow" rule. Deny rules still apply. */
  noRemember?: boolean;
  /** The card needs something only the user can give, like an API key or a sign-in, so Full access still shows it. */
  needsUser?: boolean;
}

/** Context available when deciding whether a tool call may run in parallel with other calls from the same reply. */
interface ToolConcurrencyContext {
  policy: ApprovalPolicy;
  parentPolicy?: ApprovalPolicy;
  workspace: WorkspaceView;
}

/** Whether a tool call can run concurrently with other concurrent calls from the same model reply. */
type ToolConcurrency<TInput = unknown> =
  | boolean
  | ((input: TInput, ctx: ToolConcurrencyContext) => boolean);

export interface ToolDef<S extends z.ZodType> {
  description: string;
  schema: S;
  /**
   * Calls can run at the same time as other such calls from the same model reply. Only for tools (or specific inputs)
   * that never ask for approval and don't change anything another call could be reading (unless `writes` is set, in
   * which case the runner serializes calls whose target paths overlap).
   */
  concurrent?: ToolConcurrency<z.infer<S>>;
  /**
   * The tool writes to the files named by `paths`/`files`. Used with `concurrent` so writes to disjoint files run in
   * parallel while overlapping writes or reads on the same file stay ordered.
   */
  writes?: boolean;
  /**
   * The tool only reads, by its source's own account (an MCP server's read-only hint). Subagents get such tools and no
   * others from a connected service.
   */
  readOnly?: boolean;
  /** Returns the action to approve, or null if the call never needs approval. */
  approval?: (input: z.infer<S>, ctx: PolicyContext) => Promise<Gate | null>;
  run: (input: z.infer<S>, ctx: RunContext) => Promise<ToolResult>;
  /** See `Tool.files`. */
  files?: (input: z.infer<S>) => string[];
  /** See `ToolPolicy.paths`; defaults to `files`. */
  paths?: (input: z.infer<S>) => string[];
  /** See `Tool.display`. */
  display?: (input: unknown) => ToolDisplay | undefined;
}

/** The tool name and input a call is shown with to clients, in place of the ones the model used. */
export interface ToolDisplay {
  tool: string;
  input: unknown;
}

/** The control plane's half of a tool: whether and how a call may run, and how it's shown. */
interface ToolPolicy {
  /** See `ToolDef.concurrent`. */
  concurrent?: ToolConcurrency<unknown>;
  /** See `ToolDef.writes`. */
  writes?: boolean;
  /**
   * The tool only reads, by its source's own account (an MCP server's read-only hint). Subagents get such tools and no
   * others from a connected service.
   */
  readOnly?: boolean;
  approval?: (input: unknown, ctx: PolicyContext) => Promise<Gate | null>;
  /**
   * The workspace paths a call reaches, from its parsed input. One outside the workspace is asked about before the
   * tool's own approval, and allowing it lets the sandbox reach that folder.
   */
  paths?: (input: unknown) => string[];
  /**
   * How a call shows in client events, for tools that stand in for others: an `mcp_call` shows as the MCP tool it
   * ran. Gets the model's raw input; undefined keeps the call as the model made it.
   */
  display?: (input: unknown) => ToolDisplay | undefined;
}

/** The execution plane's half of a tool: doing the work in the sandbox or an external service. */
type ToolRun = (input: unknown, ctx: RunContext) => Promise<ToolResult>;

/**
 * A tool as a session runs it, whether built in or provided by an MCP server, split by plane: `spec` is what the model
 * sees, `policy` what the control plane checks, `run` what executes.
 */
export interface Tool {
  spec: ToolSpec;
  policy: ToolPolicy;
  run: ToolRun;
}

/** Types a tool definition by its schema, without making it a tool; `toolFromDef` does both. */
export const defineTool = <S extends z.ZodType>(def: ToolDef<S>) => def;

/**
 * The way to make a tool: its definition, typed by its schema, turned into the `Tool` a session runs. Every tool module
 * exports or returns the result; higher-level helpers (`appTool`, `actionTool`) build on it.
 */
export function toolFromDef<S extends z.ZodType>(def: ToolDef<S>): Tool {
  return {
    spec: {
      description: def.description,
      inputSchema: def.schema as FlexibleSchema<unknown>,
      jsonSchema: toJSONSchema(def.schema, {io: 'input'}),
      parse(input) {
        const parsed = def.schema.safeParse(input);

        return parsed.success
          ? {ok: true, input: parsed.data}
          : {ok: false, error: parsed.error.message};
      },
      ...(def.files ? {files: def.files as ToolSpec['files']} : {}),
    },
    policy: {
      ...(def.concurrent
        ? {concurrent: def.concurrent as ToolPolicy['concurrent']}
        : {}),
      ...(def.writes ? {writes: true} : {}),
      ...(def.readOnly ? {readOnly: true} : {}),
      ...(def.approval
        ? {approval: def.approval as ToolPolicy['approval']}
        : {}),
      ...(def.display ? {display: def.display} : {}),
      ...((def.paths ?? def.files)
        ? {paths: (def.paths ?? def.files) as ToolPolicy['paths']}
        : {}),
    },
    run: def.run as ToolRun,
  };
}

const specCache = new WeakMap<object, ToolSpecs>();

/** The model's view of a tool set. Stable per set, so size measurements keyed on it stay cached. */
export function specsOf(tools: Readonly<Record<string, Tool>>): ToolSpecs {
  let specs = specCache.get(tools);

  if (!specs) {
    // A provider can return the same tools in a different order after a reload.
    // Sort the model's view once per set so the prompt prefix stays the same.
    specs = Object.fromEntries(
      Object.entries(tools)
        .sort(([a], [b]) => a.localeCompare(b, 'en'))
        .map(([name, t]) => [name, t.spec]),
    );

    specCache.set(tools, specs);
  }

  return specs;
}

export {clip} from '../../../shared/text.ts';
export {
  fail,
  ok,
  type ToolImage,
  type ToolResult,
} from '../../../shared/tool-result.ts';
