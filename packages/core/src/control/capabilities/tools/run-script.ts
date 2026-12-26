import {createHash, randomBytes} from 'node:crypto';
import {mkdir, writeFile as writeFsFile} from 'node:fs/promises';
import path from 'node:path';

import {
  CALL_TOOL,
  type ScriptStep,
  type ToolFileEdit,
} from '@n8n-werk/protocol';
import {z} from 'zod';

import {withFileLock} from '../../../execution/file-lock.ts';
import type {Job} from '../../../execution/jobs.ts';
import {ScriptProcess} from '../../../execution/script-process.ts';
import {TOOL_OUTPUT_DIR, isToolOutput} from '../../../execution/tool-output.ts';
import type {NoteCall} from '../../../intelligence/context/notes.ts';
import {imageType, looksBinaryText} from '../../../shared/file-kind.ts';
import {unlessAborted} from '../../../shared/signal.ts';
import {safeSlice} from '../../../shared/text.ts';
import {RUN_COMMAND} from '../../../shared/tool-names.ts';
import type {
  ToolResultMeta,
  ToolSpillHint,
} from '../../../shared/tool-result.ts';
import {createHistoryApi} from '../history-tool.ts';
import {
  type RunContext,
  type Tool,
  type ToolImage,
  fail,
  ok,
  toolFromDef,
} from './define-tool.ts';
import {editFile} from './edit-file.ts';
import {listAll, listFiles} from './list-files.ts';
import {multiEdit} from './multi-edit.ts';
import {readFile} from './read-file.ts';
import {incompleteNote, ripgrep} from './ripgrep.ts';
import {NO_SHELL_EDITS, runCommandTool, settleStopped} from './run-command.ts';
import {search as searchTool} from './search.ts';
import type {ToolNamespace} from './tool-catalog.ts';
import {writeFile} from './write-file.ts';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_CALLS_PER_SCRIPT = 300;
const MAX_OUTPUT_CHARS = 24_000;

const MAX_SCRIPT_STEPS = 64;
const MAX_STEP_SUBJECT_CHARS = 256;
const MAX_STEP_OUTPUT_CHARS = 2_000;
const MAX_TRACE_OUTPUT_CHARS = 12_000;
/** Kept free after a shown list for the line that counts the rest. */
const OMITTED_NOTE_CHARS = 40;
/** How long before the script's own timeout a command it waits on moves to the background, so the timeout doesn't kill it. */
const DEADLINE_MARGIN_MS = 3_000;

function clip(value: string, limit: number): string {
  return value.length > limit ? safeSlice(value, 0, limit - 1) + '…' : value;
}

/** `sh()`: no `background` parameter, but a command still running at its timeout keeps running as a job. */
const runCommandInScript = runCommandTool({
  background: false,
  scriptMode: true,
  waitHint: id =>
    ` The user watches its output live. Wait for it with bg.wait("${id}", ms) in this or a later run_script; stop it with bg.stop("${id}") when you're done with it.`,
});

export interface RunScriptOptions {
  /** Deferred/catalog namespaces accessible via `call(ns, tool, args)` and `ns.tool(args)`. */
  namespaces?: readonly ToolNamespace[];
  /** Live lookup for namespaces that connect mid-turn. */
  liveNamespaces?: () => readonly ToolNamespace[];
  /** Where scripts run, instead of with the thread's. */
  scripts?: ScriptProcess;
}

export interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

interface FailedEdit {
  path: string;
  error: string;
}

interface BgScriptRecord {
  id: string;
  title: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  startedAt: number;
  endedAt?: number;
  calls: number;
  logs: string[];
  fileEdits: ToolFileEdit[];
  failedEdits: FailedEdit[];
  heldCalls: NoteCall[];
  images: ToolImage[];
  detachedJobs: Job[];
  result?: unknown;
  error?: string;
  logFile: string;
  abort: AbortController;
  done: Promise<void>;
}

/** Background scripts by the process they run in, as a session that loads its tools again gets a new `run_script`. */
const bgScriptsOf = new WeakMap<ScriptProcess, Map<string, BgScriptRecord>>();

type Namespaces = () => ReadonlyMap<string, ToolNamespace>;
const NO_NAMESPACES: Namespaces = () => new Map();

/** What each `run_script` can call, for a script of an earlier one that is still running. */
const namespacesOf = new WeakMap<Tool, Namespaces>();

const countLines = (s: string) =>
  s === '' ? 0 : s.replace(/\n$/, '').split('\n').length;

interface ReadOptions {
  lineNumbers?: boolean;
  offset?: number;
  limit?: number;
}

function selectLines(text: string, opts?: ReadOptions): string {
  const {lineNumbers, offset, limit} = opts ?? {};
  if (!lineNumbers && offset === undefined && limit === undefined) return text;

  const start = Math.max(1, offset ?? 1);
  const end = limit === undefined ? undefined : start - 1 + limit;
  const lines = text.split('\n').slice(start - 1, end);

  return lineNumbers
    ? lines.map((line, i) => `${start + i}|${line}`).join('\n')
    : lines.join('\n');
}

function tryParseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value;

  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function unwrapToolReturn(raw: unknown): unknown {
  if (
    raw &&
    typeof raw === 'object' &&
    'output' in raw &&
    typeof (raw as {output?: unknown}).output === 'string'
  ) {
    const res = raw as {ok?: boolean; output: string};

    if (res.ok === false) {
      throw new Error(res.output);
    }

    return tryParseJson(res.output);
  }

  return tryParseJson(raw);
}

const SAFE_SHELL_TOKEN = /^[\w@%+=:,./-]+$/;

/** Quotes a single argv element for POSIX shells, leaving safe barewords unquoted. */
function shellQuoteArg(arg: string): string {
  if (arg.length > 0 && SAFE_SHELL_TOKEN.test(arg)) return arg;

  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** Converts a `sh()` command string or argv array into a shell command string. */
function normalizeShellCommand(command: string | readonly string[]): string {
  if (typeof command === 'string') return command;

  if (!Array.isArray(command) || command.length === 0) {
    throw new Error(
      'sh() expects a command string or a non-empty string[] argv.',
    );
  }

  return command
    .map((arg, index) => {
      if (typeof arg !== 'string') {
        throw new TypeError(`sh() argv[${index}] must be a string.`);
      }

      return shellQuoteArg(arg);
    })
    .join(' ');
}

/** Strips the trailing `[exit code N]` / `[timed out]` / `[stopped]` footer added by `run_command` so `sh().output` is clean stdout/stderr. */
function stripCommandFooter(raw: string): string {
  const stripped = raw.replace(
    /\n\n\[(?:exit code \d+|timed out|stopped)\](?=\n\[The sandbox|\n\[Next time|\s*$)/,
    '',
  );

  return stripped === '(no output)' ? '' : stripped;
}

/** Extracts the user-script line:col from a VM stack trace (subtracting 1 for the async wrapper line). */
function scriptErrorLocation(err: unknown): string {
  const stack =
    typeof err === 'object' &&
    err !== null &&
    'stack' in err &&
    typeof err.stack === 'string'
      ? err.stack
      : '';

  if (!stack) return '';
  const m = /run_script\.js:(\d+):(\d+)/.exec(stack);
  if (!m) return '';
  const line = Math.max(1, Number(m[1]) - 1);

  return ` (at line ${line}:${m[2]})`;
}

function formatScriptOutput(payload: unknown): string {
  const serialized = JSON.stringify(payload);

  return serialized === undefined ? String(payload) : serialized;
}

/**
 * Programmatic tool calling (`run_script`): runs an async JavaScript program in an isolated process
 * with bridged access to workspace files, structured search, edits, shell commands, background
 * script management, and all deferred catalog/MCP namespaces.
 *
 * Intermediate tool payloads stay inside the script's JS heap; only the returned summary (and
 * optional `log(...)` lines) enters the model's context window. Oversized outputs spill to disk.
 */
export function runScriptTool(options: RunScriptOptions = {}) {
  const staticByName = new Map(
    (options.namespaces ?? []).map(ns => [ns.name, ns]),
  );

  const own = options.scripts ?? new ScriptProcess();

  const currentByName = () => {
    const live = options.liveNamespaces?.();
    if (!live) return staticByName;
    const map = new Map(staticByName);
    for (const ns of live) map.set(ns.name, ns);

    return map;
  };

  const tool = toolFromDef({
    description:
      'Run an async JavaScript program to execute multi-step coding, search, edit, shell, or MCP workflows in ONE step so large raw payloads never bloat context. ' +
      'All `fs.*`, `sh`, `call`, `bg.*`, and `history.*` helpers are async - always `await` them. Inside the script you have: ' +
      '`fs.list(dir?, glob?)` -> Promise<string[]> (workspace-relative paths, e.g. `fs.list("src")` returns `["src/a.ts"]` - pass directly to `fs.read`/`fs.edit` without prepending `dir`), ' +
      '`fs.read(path, {lineNumbers?, offset?, limit?}?)` -> Promise<string> (whole file by default; 1-based line offset; guard speculative paths with `.catch(() => null)`), ' +
      '`fs.readImage(path)` -> Promise<string> (attaches PNG/JPEG/GIF/WebP to view), ' +
      '`fs.search(pattern, dir?, {glob?, ignoreCase?, literal?, maxResults?, filesOnly?}?)` -> Promise<Array<{path, line, text}>> (or Promise<string[]> with filesOnly), ' +
      '`fs.edit(path, old_string, new_string, {replaceAll?}?)` -> Promise<{ok, path, output?, error?}> (never throws on mismatch; any failed edits are also returned in `failedEdits`), ' +
      '`fs.multiEdit(path, [{old_string, new_string, replace_all?}])` -> Promise<{ok, path, output?, error?}> (never throws on mismatch), ' +
      '`fs.batchEdit([{path, edits: [{old_string, new_string, replace_all?}]}])` -> Promise<{ok, applied, failed}> (preferred for multi-file edits), ' +
      '`fs.write(path, content)` -> Promise<string>, ' +
      "`sh(command | argv[], {cwd?, timeoutMs?}?)` -> Promise<{ok, exitCode, output, running?, job?}> (pass a string for shell syntax like pipes/redirects/`&&`, or a `string[]` argv like `sh(['gh', 'pr', 'create', '--body', body])` to pass variables/multi-line text safely without shell escaping — never `JSON.stringify` into a shell string; clean stdout/stderr; `ok` is `exitCode === 0`; " +
      "a command still running at timeoutMs (default: the script's remaining timeout_ms) or near the script's own timeout keeps running as a background job and returns `{running: true, job}` instead of being killed (check r.running before running dependent commands; any jobs left running are also listed in backgroundJobs): " +
      'for long test runs, builds and installs, wait on it with `bg.wait(job, ms)` in this or a later run_script rather than detaching with nohup or &), ' +
      '`call(namespace, tool, args)` (and shorthand `ns.tool(args)` for any catalog/MCP namespace), ' +
      'persistent `state` object (kept in memory across `run_script` calls in this session), ' +
      "`bg.{list, status, wait, stop}` for background scripts and sh() jobs (`bg.wait(id, ms?)` returns a job's {status, exitCode, output since last read}), " +
      '`history.{list({turn?, threadId?, offset?, limit?, tail?}), search(pattern, {threadId?, role?, tool?, newestFirst?, limit?}), read({turn?, toolCallId?, steps?, threadId?, includeToolResults?})}` for compacted/past thread history (`history.read({toolCallId})` returns raw `{turn, step, toolCallId, tool, input, output}`), ' +
      '`log(...args)`, and `Promise.all(...)`. ' +
      `${NO_SHELL_EDITS} Use the \`fs\` helpers. ` +
      'JSON MCP outputs are auto-parsed into JS objects. Store raw records in `state` and `return` only a compact summary.',
    concurrent: false,
    schema: z.object({
      title: z
        .string()
        .min(1)
        .max(120)
        .describe('Short description of what this script does'),
      code: z
        .string()
        .min(1)
        .describe(
          'Async JS function body (top-level `await` and `return` supported). Return a compact object/array/string.',
        ),
      timeout_ms: z
        .number()
        .int()
        .min(1000)
        .max(MAX_TIMEOUT_MS)
        .optional()
        .describe(
          `Execution timeout in ms (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}). On timeout, logs collected so far are returned.`,
        ),
      background: z
        .boolean()
        .optional()
        .describe(
          'Start the script in the background and return its scriptId immediately. Check or wait on it later via bg.status(id) / bg.wait(id) inside run_script.',
        ),
    }),
    async run(
      {title, code, timeout_ms = DEFAULT_TIMEOUT_MS, background = false},
      ctx,
    ) {
      /** Keeps `state` across `run_script` calls, so fetched datasets never need re-fetching. */
      const scripts = options.scripts ?? ctx.scripts ?? own;
      const bgScripts =
        bgScriptsOf.get(scripts) ?? new Map<string, BgScriptRecord>();

      bgScriptsOf.set(scripts, bgScripts);
      const scriptSteps: ScriptStep[] = [];
      let callCount = 0;
      let singleRead:
        | {path: string; startLine: number; text: string}
        | undefined;

      let usedJobs = false;
      let remainingOutput = MAX_TRACE_OUTPUT_CHARS;

      const captureStepOutput = (step: ScriptStep, text: string) => {
        if (!text || remainingOutput <= 0) return;
        step.output = clip(
          text,
          Math.min(MAX_STEP_OUTPUT_CHARS, remainingOutput),
        );

        remainingOutput -= step.output.length;
      };

      const captureListOutput = (step: ScriptStep, files: string[]) => {
        const limit =
          Math.min(MAX_STEP_OUTPUT_CHARS, remainingOutput) - OMITTED_NOTE_CHARS;

        const kept: string[] = [];
        let used = 0;

        for (const file of files) {
          const next = used + (kept.length ? 1 : 0) + file.length;
          if (next > limit) break;
          kept.push(file);
          used = next;
        }

        if (!kept.length) return;
        const omitted = files.length - kept.length;
        const lines = omitted
          ? [
              ...kept,
              `[${omitted} more ${omitted === 1 ? 'file' : 'files'} not shown]`,
            ]
          : kept;

        captureStepOutput(step, lines.join('\n'));
      };

      // Attach a no-op rejection handler on every async helper promise returned
      // to the script so un-awaited calls that later reject (e.g. AbortError
      // when the script throws or times out) never crash the host process with
      // unhandledRejection, while callers that do await still receive the error.
      const guarded = <Args extends unknown[], Result>(
        fn: (...args: Args) => Promise<Result>,
      ): ((...args: Args) => Promise<Result>) => {
        return (...args: Args): Promise<Result> => {
          const p = fn(...args);
          p.catch(() => {});

          return p;
        };
      };

      class StepDeniedError extends Error {}

      // Reserve slots before validation/approval so parallel calls retain start order.
      // Only shell commands opt into output capture, never files or catalog payloads.
      const traced = <Args extends unknown[], Result>(
        tool: string,
        fn: (...args: Args) => Promise<Result>,
        subject: (args: Args) => unknown = args => args[0],
        finish?: (step: ScriptStep, result: Result) => void,
      ) => {
        if (background) return guarded(fn);

        return guarded(async (...args: Args): Promise<Result> => {
          if (scriptSteps.length >= MAX_SCRIPT_STEPS) return fn(...args);
          const label = subject(args);
          const step: ScriptStep = {
            tool,
            subject:
              typeof label === 'string'
                ? clip(label, MAX_STEP_SUBJECT_CHARS)
                : '',
            status: 'running',
          };

          scriptSteps.push(step);

          try {
            const result = await fn(...args);
            step.status = 'ok';
            finish?.(step, result);

            return result;
          } catch (err) {
            step.status = err instanceof StepDeniedError ? 'denied' : 'error';
            throw err;
          }
        });
      };

      const execute = async (
        scriptSignal: AbortSignal,
        onCall: () => void,
        logs: string[],
        fileEdits: ToolFileEdit[],
        images: ToolImage[],
        inFlight?: Set<string>,
        onOutput?: (chunk: string) => void,
        failedEdits: FailedEdit[] = [],
        /** When the script's timeout ends it; background scripts have none. */
        deadline?: number,
        /** Jobs detached by `sh()` during this script, so timeouts/returns/errors never hide them. */
        detachedJobs: Job[] = [],
        heldCalls: NoteCall[] = [],
      ): Promise<unknown> => {
        const track = async <T>(
          label: string,
          fn: () => Promise<T>,
        ): Promise<T> => {
          if (!inFlight) return fn();
          inFlight.add(label);

          try {
            return await fn();
          } finally {
            inFlight.delete(label);
          }
        };

        const isBackground = deadline === undefined;
        let {askApproval, authorizeTool} = ctx;
        let namespaces: Namespaces = currentByName;

        /** A script in the background may do and use what its thread may by now. */
        const follow = async () => {
          if (!isBackground || !ctx.now) return;
          const now = await ctx.now();
          ({askApproval, authorizeTool} = now);
          scriptCtx.sandbox = shCtx.sandbox = now.sandbox;
          namespaces = namespacesOf.get(now.tools.run_script!) ?? NO_NAMESPACES;
        };

        // Only sh() gets the thread's jobs (see shCtx); nested catalog tools run without them.
        const scriptCtx: RunContext = {
          ...ctx,
          signal: scriptSignal,
          // A card closes with the script that asked, which can end before its turn or outlive it.
          askApproval:
            askApproval && (gate => askApproval!(gate, scriptSignal)),
          authorizeTool:
            authorizeTool &&
            (async (tool, input, name) => {
              await follow();
              const asked = scriptCtx.sandbox;
              const shut = (tool.policy.paths?.(input) ?? []).map(path => ({
                path,
                folder: asked.outsideFolder?.(path),
              }));

              const auth = await authorizeTool!(
                tool,
                input,
                name,
                scriptSignal,
              );

              // A card can have waited long enough for them to change again.
              await follow();

              // The folders that the call was let into, and only those, are open where the script runs now too.
              for (const {path, folder} of shut)
                if (folder && !asked.outsideFolder?.(path))
                  scriptCtx.sandbox.allowFolder?.(folder);

              return auth;
            }),
          jobs: undefined,
          onOutput: onOutput ?? (() => {}),
        };

        // sh() runs as a job, so a command still running at its timeout keeps running in the background rather than
        // being killed. Jobs only count against the thread's cap once they're in the background, so parallel sh()
        // calls are fine. An unread user message doesn't move new commands to the background at once, as it does for
        // run_command: the script would carry on without their results.
        const shCtx: RunContext = {
          ...scriptCtx,
          jobs: ctx.jobs,
          steered: undefined,
        };

        // Scale the deadline reserve for short scripts (timeout_ms down to 1s) so they can still start a command,
        // while normal scripts keep the full DEADLINE_MARGIN_MS buffer.
        const deadlineMargin = Math.min(
          DEADLINE_MARGIN_MS,
          Math.max(0, Math.floor((timeout_ms - 1000) / 2)),
        );

        const minShRemaining = Math.min(1000, Math.floor(timeout_ms / 2));

        /** Raw time left before the script's timeout, less a margin; Infinity for background scripts. */
        const rawTimeLeft = () =>
          deadline === undefined
            ? Infinity
            : deadline - Date.now() - deadlineMargin;

        /** Time left before the script's timeout, less a margin, clamped to 1s for waits; Infinity for background scripts. */
        const timeLeft = () => Math.max(1000, rawTimeLeft());

        // Return early at most once per script for a pending user steer so a tight retry loop
        // (e.g. while ((await bg.wait(id)).status === 'running') {}) cannot spin-block the host event loop.
        let steerNotified = false;
        const yieldMacrotask = () =>
          new Promise<void>(resolve => setTimeout(resolve, 0));

        const checkAborted = () => {
          if (scriptSignal.aborted) {
            throw new Error('run_script aborted');
          }
        };

        const bumpCalls = () => {
          checkAborted();
          onCall();
        };

        /** Scripts get plain results, so what those leave out is said in the logs. */
        const logSkipped = (helper: string, skipped: readonly string[]) => {
          if (!skipped.length) return;
          const line = `${helper}: ${incompleteNote(skipped)}`;
          if (!logs.includes(line)) logs.push(line);
        };

        const authorize = async (
          tool: Tool,
          name: string,
          rawInput: Record<string, unknown>,
          requireWriteAuth = false,
          baseCtx: RunContext = scriptCtx,
        ) => {
          const parsed = tool.spec.parse(rawInput);

          if (!parsed.ok) {
            throw new Error(`Invalid arguments for ${name}: ${parsed.error}`);
          }

          let nestedCtx = baseCtx;

          if (baseCtx.authorizeTool) {
            const auth = await baseCtx.authorizeTool(tool, parsed.input, name);

            if ('refused' in auth) {
              throw new StepDeniedError(auth.refused.reason);
            }

            if (auth.approved) {
              nestedCtx = {...baseCtx, approved: auth.approved};
            }
          } else if (
            requireWriteAuth ||
            // A read can still require approval for a path outside the workspace.
            tool.policy.paths ||
            tool.policy.approval ||
            !tool.policy.readOnly
          ) {
            throw new StepDeniedError(
              `Tool ${name} requires approval and cannot run without session authorization`,
            );
          }

          return {input: parsed.input, runCtx: nestedCtx};
        };

        const waitForRules = async (
          tool: string,
          input: Record<string, unknown>,
        ) => {
          const call = {tool, input};
          const held = await ctx.holdForRules?.(call);
          checkAborted();
          if (!held) return;
          heldCalls.push(call);

          throw new StepDeniedError(
            "Paused before it ran, to review memory rules first. Those you haven't read yet come with the script's result: return, and carry on from this step, as what the script did before it stays done.",
          );
        };

        const authorizeAndRun = async (
          ...call: Parameters<typeof authorize>
        ) => {
          const {input, runCtx} = await authorize(...call);

          return call[0].run(input, runCtx);
        };

        const findTool = async (namespace: string, toolName: string) => {
          const byName = namespaces();
          const ns =
            byName.get(namespace) ??
            [...byName.values()].find(n => n.aliases?.includes(namespace));

          if (!ns) {
            throw new Error(
              `Unknown namespace "${namespace}". Available: ${[...byName.keys()].join(', ') || '(none)'}`,
            );
          }

          if (ns.ready) await unlessAborted(ns.ready(), scriptSignal);
          const canonicalTool = ns.toolAliases?.[toolName] ?? toolName;
          const tool = ns.tools[canonicalTool];

          if (!tool || typeof tool.run !== 'function') {
            throw new Error(
              ns.problem?.() ??
                `Unknown tool "${toolName}" in namespace "${namespace}". Available: ${Object.keys(ns.tools).join(', ')}`,
            );
          }

          return {ns, canonicalTool, tool};
        };

        const runNamespaceTool = async (
          namespace: string,
          toolName: string,
          args: Record<string, unknown> = {},
        ): Promise<unknown> => {
          bumpCalls();
          await follow();
          const {ns, canonicalTool, tool} = await findTool(namespace, toolName);

          const normalizedArgs =
            args === undefined || args === null
              ? {}
              : (JSON.parse(JSON.stringify(args)) as Record<string, unknown>);

          const parsed = tool.spec.parse(normalizedArgs);

          if (!parsed.ok) {
            throw new Error(
              `Invalid arguments for ${namespace}.${toolName}: ${parsed.error}. Schema: ${JSON.stringify(tool.spec.jsonSchema)}`,
            );
          }

          await waitForRules(CALL_TOOL, {
            namespace: ns.name,
            tool: canonicalTool,
          });

          let nestedCtx = scriptCtx;

          if (scriptCtx.authorizeTool) {
            const auth = await scriptCtx.authorizeTool(
              tool,
              parsed.input,
              ns.displayName?.(toolName) ?? `${namespace}.${toolName}`,
            );

            if ('refused' in auth) {
              throw new Error(auth.refused.reason);
            }

            if (auth.approved) {
              nestedCtx = {...scriptCtx, approved: auth.approved};
            }
          } else if (tool.policy.approval || !tool.policy.readOnly) {
            throw new Error(
              `Tool ${namespace}.${toolName} requires approval and cannot run without session authorization`,
            );
          }

          // The thread can have lost it while its card waited.
          const {tool: now} = await findTool(namespace, toolName);
          const raw = await track(`${namespace}.${toolName}`, () =>
            now.run(parsed.input, nestedCtx),
          );

          if (raw.images?.length) {
            images.push(...raw.images);
          }

          return unwrapToolReturn(raw);
        };

        const callNamespaceTool = traced(
          'call_tool',
          runNamespaceTool,
          ([ns, name]) =>
            typeof ns === 'string' && typeof name === 'string'
              ? ns + '.' + name
              : '',
        );

        const fsOps = Object.assign(
          Object.create(null) as Record<string, unknown>,
          {
            list: async (dir?: string, glob?: string): Promise<string[]> => {
              bumpCalls();
              await authorize(listFiles, 'list_files', {
                ...(dir !== undefined ? {path: dir} : {}),
                ...(glob !== undefined ? {glob} : {}),
              });

              const {files, skipped} = await listAll(
                scriptCtx.sandbox,
                dir ?? '.',
                glob,
                scriptSignal,
              );

              logSkipped(`fs.list(${JSON.stringify(dir ?? '.')})`, skipped);

              return files.map(f => path.posix.join(dir ?? '.', f));
            },

            read: async (
              filePath: string,
              opts?: ReadOptions,
            ): Promise<string> => {
              bumpCalls();
              const normalizedOffset =
                opts?.offset !== undefined
                  ? Math.max(1, Math.floor(opts.offset))
                  : undefined;

              const normalizedLimit =
                opts?.limit !== undefined
                  ? Math.max(1, Math.floor(opts.limit))
                  : undefined;

              const parsed = readFile.spec.parse({
                path: filePath,
                ...(normalizedOffset !== undefined
                  ? {offset: normalizedOffset}
                  : {}),
                ...(normalizedLimit !== undefined
                  ? {limit: normalizedLimit}
                  : {}),
              });

              if (!parsed.ok) {
                throw new Error(
                  `Invalid arguments for read_file: ${parsed.error}`,
                );
              }

              if (scriptCtx.authorizeTool) {
                const auth = await scriptCtx.authorizeTool(
                  readFile,
                  parsed.input,
                  'read_file',
                );

                if ('refused' in auth) {
                  throw new Error(auth.refused.reason);
                }
              }

              const text = (await isToolOutput(
                filePath,
                scriptCtx.sandbox.toolOutputFiles,
              ))
                ? await scriptCtx.sandbox.readAbsolute(filePath)
                : await withFileLock(
                    scriptCtx.sandbox.resolve(filePath),
                    scriptSignal,
                    () => scriptCtx.sandbox.readFile(filePath),
                  );

              if (looksBinaryText(text)) {
                if (scriptCtx.sandbox.readBytes) {
                  const mediaType = imageType(
                    await scriptCtx.sandbox.readBytes(filePath),
                  );

                  if (mediaType) {
                    throw new Error(
                      `${filePath} is an image (${mediaType}); use fs.readImage(${JSON.stringify(filePath)}) to view it.`,
                    );
                  }
                }

                throw new Error(`${filePath} is a binary file, not text.`);
              }

              const result = selectLines(text, opts);

              if (!background && callCount === 1) {
                singleRead = {
                  path: filePath,
                  startLine: normalizedOffset ?? 1,
                  text: result,
                };
              }

              return result;
            },

            readImage: async (
              filePath: string,
            ): Promise<{
              path: string;
              mediaType: string;
              bytes: number;
              summary: string;
            }> => {
              bumpCalls();
              const res = await authorizeAndRun(readFile, 'read_file', {
                path: filePath,
              });

              if (!res.ok) throw new Error(res.output);

              if (!res.images?.length) {
                throw new Error(
                  `${filePath} is not a supported image (PNG, JPEG, GIF, WebP).`,
                );
              }

              images.push(...res.images);
              const first = res.images[0]!;

              return {
                path: filePath,
                mediaType: first.mediaType,
                bytes: first.data.byteLength,
                summary: res.output,
              };
            },

            search: async (
              pattern: string,
              dir = '.',
              opts?: {
                glob?: string;
                ignoreCase?: boolean;
                literal?: boolean;
                maxResults?: number;
                filesOnly?: boolean;
              },
            ): Promise<SearchMatch[] | string[]> => {
              bumpCalls();
              const parsed = searchTool.spec.parse({
                pattern,
                path: dir,
                ...(opts?.glob ? {glob: opts.glob} : {}),
                ...(opts?.ignoreCase ? {ignore_case: true} : {}),
                ...(opts?.literal ? {literal: true} : {}),
                ...(opts?.maxResults !== undefined
                  ? {max_results: opts.maxResults}
                  : {}),
                ...(opts?.filesOnly ? {files_only: true} : {}),
              });

              if (!parsed.ok) {
                throw new Error(
                  `Invalid arguments for search: ${parsed.error}`,
                );
              }

              if (scriptCtx.authorizeTool) {
                const auth = await scriptCtx.authorizeTool(
                  searchTool,
                  parsed.input,
                  'search',
                );

                if ('refused' in auth) {
                  throw new Error(auth.refused.reason);
                }
              }

              const args = [
                '--no-heading',
                '--color=never',
                '-g',
                '!.git',
                '--hidden',
              ];

              if (opts?.filesOnly) {
                args.push('-l');
              } else {
                args.push('-n', '--with-filename');
              }

              if (opts?.ignoreCase) args.push('-i');
              if (opts?.literal) args.push('-F');
              if (opts?.glob) args.push('-g', opts.glob);

              const multi = scriptCtx.sandbox.mounts.length > 1;
              const targets = (await isToolOutput(
                dir,
                scriptCtx.sandbox.toolOutputFiles,
              ))
                ? [
                    {
                      cwd: path.dirname(dir),
                      target: path.basename(dir),
                      name: '',
                    },
                  ]
                : scriptCtx.sandbox.locate(dir).map(({mount, abs}) => ({
                    cwd: mount.path,
                    target: path.relative(mount.path, abs) || '.',
                    name: mount.name,
                  }));

              const rg = async (cwd: string, target: string, name: string) => {
                const r = await ripgrep(
                  scriptCtx.sandbox,
                  [...args, '-e', pattern, target],
                  {cwd, signal: scriptSignal},
                );

                if (r.error) throw new Error(r.error);
                logSkipped(
                  'fs.search',
                  r.skipped.map(s => (multi && name ? `${name}/${s}` : s)),
                );

                return r.stdout;
              };

              if (opts?.filesOnly) {
                const files: string[] = [];

                for (const {cwd, target, name} of targets) {
                  for (const line of (await rg(cwd, target, name)).split(
                    '\n',
                  )) {
                    const trimmed = line.trim().replace(/^\.\//, '');
                    if (!trimmed) continue;
                    files.push(multi && name ? `${name}/${trimmed}` : trimmed);

                    if (
                      opts.maxResults !== undefined &&
                      files.length >= opts.maxResults
                    ) {
                      return files;
                    }
                  }
                }

                return files;
              }

              const matches: SearchMatch[] = [];

              for (const {cwd, target, name} of targets) {
                for (const rawLine of (await rg(cwd, target, name)).split(
                  '\n',
                )) {
                  if (!rawLine) continue;
                  const match = /^(.+?):(\d+):(.*)$/.exec(rawLine);
                  if (!match) continue;
                  const relPath = match[1]!.replace(/^\.\//, '');
                  matches.push({
                    path: multi && name ? `${name}/${relPath}` : relPath,
                    line: Number(match[2]),
                    text: match[3]!,
                  });

                  if (
                    opts?.maxResults !== undefined &&
                    matches.length >= opts.maxResults
                  ) {
                    return matches;
                  }
                }
              }

              return matches;
            },

            edit: async (
              filePath: string,
              oldString: string,
              newString: string,
              opts?: {replaceAll?: boolean},
            ): Promise<{
              ok: boolean;
              path: string;
              output?: string;
              error?: string;
            }> => {
              bumpCalls();
              const res = await authorizeAndRun(
                editFile,
                'edit_file',
                {
                  path: filePath,
                  old_string: oldString,
                  new_string: newString,
                  ...(opts?.replaceAll ? {replace_all: true} : {}),
                },
                true,
              );

              if (!res.ok) {
                failedEdits.push({path: filePath, error: res.output});

                return {ok: false, path: filePath, error: res.output};
              }

              fileEdits.push({
                kind: 'edit',
                path: filePath,
                oldString,
                newString,
                ...(opts?.replaceAll ? {replaceAll: true} : {}),
              });

              return {ok: true, path: filePath, output: res.output};
            },

            multiEdit: async (
              filePath: string,
              edits: Array<{
                old_string?: string;
                new_string?: string;
                replace_all?: boolean;
                oldString?: string;
                newString?: string;
                replaceAll?: boolean;
              }>,
            ): Promise<{
              ok: boolean;
              path: string;
              output?: string;
              error?: string;
            }> => {
              bumpCalls();
              const normalizedEdits = Array.isArray(edits)
                ? edits.map(e => ({
                    old_string: e.old_string ?? e.oldString ?? '',
                    new_string: e.new_string ?? e.newString ?? '',
                    ...((e.replace_all ?? e.replaceAll)
                      ? {replace_all: true}
                      : {}),
                  }))
                : edits;

              const res = await authorizeAndRun(
                multiEdit,
                'multi_edit',
                {path: filePath, edits: normalizedEdits},
                true,
              );

              if (!res.ok) {
                failedEdits.push({path: filePath, error: res.output});

                return {ok: false, path: filePath, error: res.output};
              }

              for (const e of normalizedEdits) {
                fileEdits.push({
                  kind: 'edit',
                  path: filePath,
                  oldString: e.old_string,
                  newString: e.new_string,
                  ...(e.replace_all ? {replaceAll: true} : {}),
                });
              }

              return {ok: true, path: filePath, output: res.output};
            },

            write: async (
              filePath: string,
              content: string,
            ): Promise<string> => {
              bumpCalls();
              const res = await authorizeAndRun(
                writeFile,
                'write_file',
                {path: filePath, content},
                true,
              );

              if (!res.ok) throw new Error(res.output);
              fileEdits.push({
                kind: 'write',
                path: filePath,
                lines: countLines(content),
              });

              return res.output;
            },
          },
        );

        const tracedMultiEdit = traced(
          'multi_edit',
          fsOps.multiEdit,
          undefined,
          (step, res) => {
            if (!res.ok) {
              step.status = 'error';
              step.output = res.error;
            }
          },
        );

        const fsApi = Object.freeze(
          Object.assign(fsOps, {
            list: traced(
              'list_files',
              fsOps.list,
              ([dir = '.']) => dir,
              (step, files) => {
                step.count = files.length;
                captureListOutput(step, files);
              },
            ),
            read: traced('read_file', fsOps.read, undefined, (step, text) => {
              step.count = text
                ? (text.match(/\n/g)?.length ?? 0) +
                  (text.endsWith('\n') ? 0 : 1)
                : 0;
            }),
            readImage: traced('read_file', fsOps.readImage),
            search: traced(
              'search',
              fsOps.search,
              undefined,
              (step, matches) => {
                step.count = matches.length;
                if (!matches.length) return;
                const lines = matches.map(m =>
                  typeof m === 'string' ? m : `${m.path}:${m.line}:${m.text}`,
                );

                captureStepOutput(step, lines.join('\n'));
              },
            ),
            edit: traced('edit_file', fsOps.edit, undefined, (step, res) => {
              if (!res.ok) {
                step.status = 'error';
                step.output = res.error;
              }
            }),
            multiEdit: tracedMultiEdit,
            batchEdit: guarded(
              async (
                entries: Array<{
                  path: string;
                  edits: Array<{
                    old_string: string;
                    new_string: string;
                    replace_all?: boolean;
                  }>;
                }>,
              ): Promise<{
                ok: boolean;
                applied: string[];
                failed: Array<{path: string; error: string}>;
              }> => {
                if (!Array.isArray(entries)) {
                  throw new Error(
                    'fs.batchEdit expects an array of {path, edits}',
                  );
                }

                const applied: string[] = [];
                const failed: Array<{path: string; error: string}> = [];

                for (const entry of entries) {
                  try {
                    const res = await tracedMultiEdit(entry.path, entry.edits);

                    if (res.ok) {
                      applied.push(entry.path);
                    } else {
                      failed.push({
                        path: entry.path,
                        error: res.error ?? 'edit failed',
                      });
                    }
                  } catch (err) {
                    if (scriptSignal.aborted) throw err;
                    const failure = {
                      path: entry.path,
                      error: err instanceof Error ? err.message : String(err),
                    };

                    failed.push(failure);
                    failedEdits.push(failure);
                  }
                }

                return {ok: failed.length === 0, applied, failed};
              },
            ),
            write: traced('write_file', fsOps.write),
          }),
        );

        const runShell = async (
          command: string | readonly string[],
          opts?: {cwd?: string; timeoutMs?: number},
        ): Promise<{
          ok: boolean;
          exitCode: number | null;
          output: string;
          running?: boolean;
          job?: string;
        }> => {
          bumpCalls();
          const cmd = normalizeShellCommand(command);
          await waitForRules(RUN_COMMAND, {
            command: cmd,
            ...(opts?.cwd !== undefined && {cwd: opts.cwd}),
          });

          const label = `sh(${cmd.length > 48 ? `${cmd.slice(0, 48)}…` : cmd})`;
          // With jobs, refuse to start a new command in the last few seconds before the script's timeout (which
          // would immediately detach as an accidental background job), and honor the script's remaining budget when
          // the caller didn't pass a shorter per-command timeoutMs.
          let timeoutMs = opts?.timeoutMs;

          if (ctx.jobs) {
            const remaining = rawTimeLeft();

            if (remaining < minShRemaining) {
              throw new Error(
                'Not enough time left before run_script timeout_ms to start another command; return what you have and continue in the next step.',
              );
            }

            const requested =
              opts?.timeoutMs ??
              (Number.isFinite(remaining) ? remaining : DEFAULT_TIMEOUT_MS);

            timeoutMs = Math.max(1000, Math.min(requested, remaining));
          }

          const res = await track(label, () =>
            authorizeAndRun(
              runCommandInScript,
              'run_command',
              {
                command: cmd,
                ...(opts?.cwd !== undefined ? {cwd: opts.cwd} : {}),
                ...(timeoutMs !== undefined ? {timeout_ms: timeoutMs} : {}),
              },
              true,
              shCtx,
            ),
          );

          if (res.meta?.job) {
            const job = ctx.jobs?.get(res.meta.job);
            if (job && !detachedJobs.includes(job)) detachedJobs.push(job);

            return {
              ok: false,
              exitCode: null,
              output: res.output,
              running: true,
              job: res.meta.job,
            };
          }

          const exitCode = res.meta?.exitCode ?? null;

          return {
            ok: res.ok && exitCode === 0,
            exitCode,
            output: stripCommandFooter(res.output),
          };
        };

        const shFn = traced(
          'run_command',
          runShell,
          ([command]) =>
            Array.isArray(command)
              ? command
                  .map(arg =>
                    typeof arg === 'string' ? shellQuoteArg(arg) : String(arg),
                  )
                  .join(' ')
              : command,
          (step, result) => {
            if (!result.ok && !result.running) step.status = 'error';
            if (result.exitCode !== null) step.exitCode = result.exitCode;

            captureStepOutput(step, result.output);
          },
        );

        // Commands sh() left running in the background: bg.status/wait/stop take their `job_` ids too.
        const isJobId = (id: unknown): id is string =>
          typeof id === 'string' && id.startsWith('job_');

        const jobFor = (id: string): Job => {
          const all = ctx.jobs;
          if (!all)
            throw new Error("Background commands aren't available here.");
          const job = all.get(id);
          if (job) return job;
          const lost = all.lost(id);

          throw new Error(
            lost
              ? `${id} (\`${lost.command}\`) ended when Boxy closed.${lost.logFile ? ` What it printed is in ${lost.logFile}.` : ''}`
              : `Unknown job "${id}"`,
          );
        };

        const jobView = (job: Job, output: string, note?: string) => {
          // Once its ending has been read here, the next turn doesn't announce it again.
          if (!job.running) job.reported = true;

          const stoppedNote =
            job.stoppedBy === 'user'
              ? "The user stopped it: don't restart it unless they ask."
              : undefined;

          const mergedNote =
            [note, stoppedNote].filter(Boolean).join(' ') || undefined;

          return {
            id: job.id,
            command: job.command,
            status: job.running ? 'running' : job.state,
            ...(job.stoppedBy ? {stoppedBy: job.stoppedBy} : {}),
            exitCode: job.exitCode,
            elapsedMs: (job.endedAt ?? Date.now()) - job.startedAt,
            output,
            ...(mergedNote ? {note: mergedNote} : {}),
            logFile: job.logFile,
          };
        };

        const waitJob = async (id: string, waitMs: number) => {
          const job = jobFor(id);
          let note: string | undefined;

          if (job.running) {
            if (!isBackground && !steerNotified && ctx.steered?.()) {
              steerNotified = true;
              await yieldMacrotask();
              note =
                'Stopped waiting because the user sent a message: return and reply to it before waiting again.';
            } else {
              const limit = Math.min(waitMs, MAX_TIMEOUT_MS, timeLeft());
              const allowWake = !isBackground && !steerNotified;
              ctx.jobs!.update(job, {waiting: true});
              const r = await job.wait(limit, scriptSignal, {wake: allowWake});
              if (job.running) ctx.jobs!.update(job, {waiting: false});
              if (r === 'woken') steerNotified = true;
              note =
                r === 'woken'
                  ? 'Stopped waiting because the user sent a message: return and reply to it before waiting again.'
                  : r === 'quiet'
                    ? "It has printed nothing for 2 minutes; it may be waiting for input it can't get."
                    : undefined;
            }
          }

          return jobView(job, job.read(), note);
        };

        const stopJob = async (id: string) => {
          const job = jobFor(id);

          if (job.running) {
            job.stop('agent');
            await settleStopped(job);
          }

          return jobView(job, job.read());
        };

        const scriptDetachedJobs = (s: BgScriptRecord) =>
          s.detachedJobs
            .filter(j => j.running)
            .map(j => ({
              id: j.id,
              command: j.command,
              elapsedMs: Date.now() - j.startedAt,
              logFile: j.logFile,
            }));

        // Straight into this script's result, so it can't leave them out.
        const takeReports = (s: BgScriptRecord) => {
          for (const f of s.failedEdits)
            if (!failedEdits.includes(f)) failedEdits.push(f);
          for (const c of s.heldCalls)
            if (!heldCalls.includes(c)) heldCalls.push(c);
        };

        const stopBgScript = async (s: BgScriptRecord) => {
          // Now too, as this script can end before the other one does.
          takeReports(s);

          if (s.status === 'running') {
            s.status = 'stopped';
            s.endedAt = Date.now();
            s.abort.abort();

            let grace: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              s.done,
              new Promise<void>(resolve => {
                grace = setTimeout(resolve, 3_000);
                grace.unref();
              }),
            ]);

            if (grace) clearTimeout(grace);
          }

          takeReports(s);

          const backgroundJobs = scriptDetachedJobs(s);

          return {
            id: s.id,
            status: s.status,
            ...(backgroundJobs.length > 0 ? {backgroundJobs} : {}),
          };
        };

        const bgApi = Object.freeze(
          Object.assign(Object.create(null) as Record<string, unknown>, {
            list: () => {
              usedJobs = true;

              return [
                ...[...bgScripts.values()].map(s => ({
                  id: s.id,
                  title: s.title,
                  status: s.status,
                  calls: s.calls,
                  elapsedMs: (s.endedAt ?? Date.now()) - s.startedAt,
                  logFile: s.logFile,
                })),
                ...(ctx.jobs?.running() ?? [])
                  .filter(j => j.background)
                  .map(j => ({
                    id: j.id,
                    command: j.command,
                    status: 'running',
                    elapsedMs: Date.now() - j.startedAt,
                    logFile: j.logFile,
                  })),
              ];
            },
            status: (id: string) => {
              usedJobs = true;

              if (isJobId(id)) {
                const job = jobFor(id);

                return jobView(job, job.last(2_000));
              }

              const s = bgScripts.get(id);
              if (!s)
                throw new Error(
                  `Unknown background script "${id}" (if it was started before an app restart, it is no longer running).`,
                );
              if (s.fileEdits.length) fileEdits.push(...s.fileEdits.splice(0));
              if (s.images.length) images.push(...s.images.splice(0));
              takeReports(s);

              const backgroundJobs = scriptDetachedJobs(s);

              return {
                id: s.id,
                title: s.title,
                status: s.status,
                calls: s.calls,
                elapsedMs: (s.endedAt ?? Date.now()) - s.startedAt,
                logs: s.logs.slice(-50),
                ...(backgroundJobs.length > 0 ? {backgroundJobs} : {}),
                ...(s.status === 'completed' ? {result: s.result} : {}),
                ...(s.error ? {error: s.error} : {}),
                logFile: s.logFile,
              };
            },
            wait: traced(
              'bg_wait',
              async (id: string, waitMs: number = 60_000) => {
                usedJobs = true;
                if (isJobId(id)) return waitJob(id, waitMs);
                const s = bgScripts.get(id);
                if (!s)
                  throw new Error(
                    `Unknown background script "${id}" (if it was started before an app restart, it is no longer running).`,
                  );

                // Now too, as this script can end before the wait does.
                takeReports(s);
                let note: string | undefined;

                if (s.status === 'running') {
                  if (!isBackground && !steerNotified && ctx.steered?.()) {
                    steerNotified = true;
                    await yieldMacrotask();
                    note =
                      'Stopped waiting because the user sent a message: return and reply to it before waiting again.';
                  } else {
                    const limit = Math.min(waitMs, MAX_TIMEOUT_MS, timeLeft());
                    const allowWake = !isBackground && !steerNotified;
                    let t: ReturnType<typeof setTimeout> | undefined;
                    let offWake: (() => void) | undefined;
                    let onAbort: (() => void) | undefined;

                    const reason = await Promise.race([
                      s.done.then(() => 'done' as const),
                      new Promise<'timeout' | 'woken' | 'aborted'>(resolve => {
                        t = setTimeout(() => resolve('timeout'), limit);
                        t.unref();

                        if (allowWake) {
                          offWake = ctx.jobs?.onWake(() => resolve('woken'));
                        }

                        onAbort = () => resolve('aborted');
                        scriptSignal.addEventListener('abort', onAbort, {
                          once: true,
                        });
                      }),
                    ]);

                    if (t) clearTimeout(t);
                    offWake?.();

                    if (onAbort) {
                      scriptSignal.removeEventListener('abort', onAbort);
                    }

                    if (reason === 'woken') {
                      steerNotified = true;
                      note =
                        'Stopped waiting because the user sent a message: return and reply to it before waiting again.';
                    }
                  }
                }

                if (s.fileEdits.length)
                  fileEdits.push(...s.fileEdits.splice(0));
                if (s.images.length) images.push(...s.images.splice(0));
                takeReports(s);

                const backgroundJobs = scriptDetachedJobs(s);

                return {
                  id: s.id,
                  title: s.title,
                  status: s.status,
                  calls: s.calls,
                  elapsedMs: (s.endedAt ?? Date.now()) - s.startedAt,
                  logs: s.logs.slice(-50),
                  ...(note ? {note} : {}),
                  ...(backgroundJobs.length > 0 ? {backgroundJobs} : {}),
                  ...(s.status === 'completed' ? {result: s.result} : {}),
                  ...(s.error ? {error: s.error} : {}),
                  logFile: s.logFile,
                };
              },
              ([id]) => id,
            ),
            stop: (id: string) => {
              usedJobs = true;

              if (!background && scriptSteps.length < MAX_SCRIPT_STEPS) {
                scriptSteps.push({
                  tool: 'bg_stop',
                  subject: clip(String(id), MAX_STEP_SUBJECT_CHARS),
                  status: 'ok',
                });
              }

              if (isJobId(id)) return guarded(stopJob)(id);
              const s = bgScripts.get(id);
              if (!s)
                throw new Error(
                  `Unknown background script "${id}" (if it was started before an app restart, it is no longer running).`,
                );

              return guarded(stopBgScript)(s);
            },
          }),
        );

        const logFn = (...args: unknown[]) => {
          const line = args
            .map(a => (typeof a === 'string' ? a : JSON.stringify(a)))
            .join(' ');

          if (logs.length < 200) logs.push(line);
        };

        const rawHistoryApi = ctx.history
          ? createHistoryApi(
              ctx.history,
              ctx.callId ? {excludeCallId: ctx.callId} : {},
            )
          : undefined;

        const historyApi = rawHistoryApi
          ? Object.freeze(
              Object.assign(Object.create(null) as Record<string, unknown>, {
                list: traced(
                  'read_history',
                  async (opts?: Parameters<typeof rawHistoryApi.list>[0]) => {
                    bumpCalls();

                    return rawHistoryApi.list(opts);
                  },
                  ([opts]) =>
                    opts?.turn !== undefined
                      ? `list turn ${opts.turn}`
                      : opts?.threadId || opts?.thread_id
                        ? `list ${opts.threadId ?? opts.thread_id}`
                        : 'list turns',
                ),
                search: traced(
                  'read_history',
                  async (
                    pattern: Parameters<typeof rawHistoryApi.search>[0],
                    opts?: Parameters<typeof rawHistoryApi.search>[1],
                  ) => {
                    bumpCalls();

                    return rawHistoryApi.search(pattern, opts);
                  },
                  ([pattern]) => {
                    if (typeof pattern === 'string') return pattern;

                    if (pattern && typeof pattern === 'object') {
                      if ('source' in pattern)
                        return String((pattern as {source: unknown}).source);
                      const p =
                        (pattern as Record<string, unknown>).pattern ??
                        (pattern as Record<string, unknown>).query ??
                        (pattern as Record<string, unknown>).search;

                      if (typeof p === 'string') return p;
                    }

                    return '';
                  },
                ),
                read: traced(
                  'read_history',
                  async (opts: Parameters<typeof rawHistoryApi.read>[0]) => {
                    bumpCalls();

                    return rawHistoryApi.read(opts);
                  },
                  ([opts]) => {
                    if (typeof opts === 'string') return opts;
                    const callId = opts?.toolCallId || opts?.tool_call_id;
                    if (callId) return callId;
                    const tid = opts?.threadId || opts?.thread_id;
                    if (opts?.turn !== undefined)
                      return tid
                        ? `${tid} turn ${opts.turn}`
                        : `turn ${opts.turn}`;

                    return tid ?? '';
                  },
                ),
              }),
            )
          : undefined;

        checkAborted();
        const loss = scripts.takeLoss();
        if (loss) logs.push(`\`state\` is empty again: ${loss}`);

        return scripts.run(
          ctx.sandbox,
          {
            code,
            filename: 'run_script.js',
            api: {
              call: callNamespaceTool,
              fs: fsApi,
              sh: shFn,
              bg: bgApi,
              ...(historyApi ? {history: historyApi} : {}),
              log: logFn,
            },
            namespaces: [...currentByName().values()].flatMap(ns => [
              ns.name,
              ...(ns.aliases ?? []),
            ]),
          },
          scriptSignal,
        );
      };

      if (background) {
        const scriptId = `scr_${randomBytes(3).toString('hex')}`;
        const logFile = path.join(
          TOOL_OUTPUT_DIR,
          `${scriptId}-${randomBytes(12).toString('hex')}.json`,
        );

        const abort = new AbortController();
        const record: BgScriptRecord = {
          id: scriptId,
          title,
          status: 'running',
          startedAt: Date.now(),
          calls: 0,
          logs: [],
          fileEdits: [],
          failedEdits: [],
          heldCalls: [],
          images: [],
          detachedJobs: [],
          logFile,
          abort,
          done: Promise.resolve(),
        };

        const persist = async () => {
          try {
            await mkdir(TOOL_OUTPUT_DIR, {recursive: true});
            await writeFsFile(
              logFile,
              JSON.stringify(
                {
                  id: record.id,
                  title: record.title,
                  status: record.status,
                  calls: record.calls,
                  elapsedMs: (record.endedAt ?? Date.now()) - record.startedAt,
                  logs: record.logs,
                  failedEdits: record.failedEdits,
                  result: record.result,
                  error: record.error,
                },
                null,
                2,
              ),
              {flag: 'wx', mode: 0o600},
            );

            ctx.sandbox.toolOutputFiles?.add(logFile);
          } catch {
            // Best-effort log persistence.
          }
        };

        record.done = execute(
          abort.signal,
          () => {
            record.calls++;

            if (record.calls > MAX_CALLS_PER_SCRIPT) {
              throw new Error(
                `Script exceeded maximum of ${MAX_CALLS_PER_SCRIPT} tool calls`,
              );
            }
          },
          record.logs,
          record.fileEdits,
          record.images,
          undefined,
          undefined,
          record.failedEdits,
          undefined,
          record.detachedJobs,
          record.heldCalls,
        ).then(
          async value => {
            abort.abort();

            if (record.status === 'running') {
              record.status = 'completed';
              record.result = value;
              record.endedAt = Date.now();
            }

            await persist();
          },
          async err => {
            abort.abort();

            if (record.status === 'running') {
              record.status = 'failed';
              record.error = err instanceof Error ? err.message : String(err);
              record.endedAt = Date.now();
            }

            await persist();
          },
        );

        bgScripts.set(scriptId, record);

        return ok(
          JSON.stringify({
            background: true,
            scriptId,
            status: 'running',
            logFile,
          }),
          `Started background script ${scriptId}: ${title}`,
        );
      }

      if (ctx.signal.aborted) {
        return fail(`run_script failed (${title}): run_script aborted`);
      }

      const startedAt = Date.now();
      const logs: string[] = [];
      const fileEdits: ToolFileEdit[] = [];
      const failedEdits: FailedEdit[] = [];
      const heldCalls: NoteCall[] = [];
      const images: ToolImage[] = [];

      // Pending operations can settle after timeout or a parallel rejection.
      const metadata = (spill?: ToolSpillHint, value?: unknown) => {
        if (
          !scriptSteps.length &&
          !fileEdits.length &&
          !heldCalls.length &&
          !spill
        )
          return {};
        const meta: ToolResultMeta = {};
        if (heldCalls.length) meta.heldCalls = [...heldCalls];
        if (spill) meta.spill = spill;
        if (fileEdits.length) meta.fileEdits = fileEdits;
        if (scriptSteps.length)
          meta.scriptSteps = scriptSteps.map(step => ({...step}));

        // Only compare reads when the script returns the file text unchanged.
        if (
          singleRead &&
          singleRead.text === value &&
          !logs.length &&
          !usedJobs
        ) {
          const {path, startLine, text} = singleRead;
          meta.scriptRead = {
            path,
            startLine,
            hash: createHash('sha256').update(text).digest('hex'),
          };
        }

        return {meta};
      };

      const inFlight = new Set<string>();
      const detachedJobs: Job[] = [];
      const runningDetachedJobs = () =>
        detachedJobs
          .filter(j => j.running)
          .map(j => ({
            id: j.id,
            command: j.command,
            elapsedMs: Date.now() - j.startedAt,
            logFile: j.logFile,
          }));

      const runAbort = new AbortController();
      const onParentAbort = () => runAbort.abort();
      ctx.signal.addEventListener('abort', onParentAbort, {once: true});

      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      let settled = false;
      const forwardOutput = ctx.onOutput
        ? (chunk: string) => {
            if (!settled && !runAbort.signal.aborted) {
              ctx.onOutput?.(chunk);
            }
          }
        : undefined;

      try {
        const promise = execute(
          runAbort.signal,
          () => {
            callCount++;
            // Release the first result as soon as the script does more work.
            if (callCount > 1) singleRead = undefined;

            if (callCount > MAX_CALLS_PER_SCRIPT) {
              throw new Error(
                `Script exceeded maximum of ${MAX_CALLS_PER_SCRIPT} tool calls`,
              );
            }
          },
          logs,
          fileEdits,
          images,
          inFlight,
          forwardOutput,
          failedEdits,
          startedAt + timeout_ms,
          detachedJobs,
          heldCalls,
        );

        const value = await Promise.race([
          promise,
          new Promise<undefined>((resolve, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              runAbort.abort();
              resolve(undefined);
            }, timeout_ms);

            timer.unref();
            ctx.signal.addEventListener(
              'abort',
              () => reject(new Error('run_script aborted')),
              {once: true},
            );
          }),
        ]);

        settled = true;
        runAbort.abort();

        const durationMs = Date.now() - startedAt;

        const backgroundJobs = runningDetachedJobs();

        if (timedOut) {
          const payload = {
            timedOut: true,
            timeoutMs: timeout_ms,
            ...(inFlight.size > 0 ? {inFlight: [...inFlight]} : {}),
            ...(backgroundJobs.length > 0 ? {backgroundJobs} : {}),
            ...(failedEdits.length > 0 ? {failedEdits} : {}),
            logs,
            meta: {calls: callCount, durationMs},
          };

          const res = ok(
            formatScriptOutput(payload),
            `${title} (timed out after ${durationMs}ms, ${callCount} calls)`,
          );

          return {
            ...res,
            ...metadata({maxChars: MAX_OUTPUT_CHARS}),
            ...(images.length ? {images} : {}),
          };
        }

        const payload = {
          result: value,
          ...(backgroundJobs.length > 0 ? {backgroundJobs} : {}),
          ...(failedEdits.length > 0 ? {failedEdits} : {}),
          ...(logs.length > 0 ? {logs} : {}),
          meta: {calls: callCount, durationMs},
        };

        const res = ok(
          formatScriptOutput(payload),
          `${title} (${callCount} calls, ${durationMs}ms)`,
        );

        return {
          ...res,
          ...metadata({maxChars: MAX_OUTPUT_CHARS}, value),
          ...(images.length ? {images} : {}),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const loc = scriptErrorLocation(err);
        const appliedPaths = [...new Set(fileEdits.map(e => e.path))];
        const appliedTail = appliedPaths.length
          ? `\nEdits already applied to disk before error (${appliedPaths.length} ${appliedPaths.length === 1 ? 'file' : 'files'}): ${appliedPaths.join(', ')}`
          : '';

        const failedTail = failedEdits.length
          ? `\nEdits that failed before error:\n${failedEdits.map(e => `- ${e.path}: ${e.error}`).join('\n')}`
          : '';

        const backgroundJobs = runningDetachedJobs();
        const jobsTail = backgroundJobs.length
          ? `\nBackground commands still running from this script (${backgroundJobs.length}) — wait with bg.wait(id) or stop with bg.stop(id):\n${backgroundJobs.map(j => `- ${j.id}: \`${j.command}\``).join('\n')}`
          : '';

        const logTail = logs.length
          ? `\nLogs before error:\n${logs.join('\n')}`
          : '';

        const res = fail(
          `run_script failed (${title}): ${msg}${loc}${appliedTail}${failedTail}${jobsTail}${logTail}`,
        );

        return {...res, ...metadata()};
      } finally {
        settled = true;
        runAbort.abort();
        if (timer) clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onParentAbort);
      }
    },
  });

  namespacesOf.set(tool, currentByName);

  return tool;
}
