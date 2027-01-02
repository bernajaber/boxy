import {createHash, randomBytes} from 'node:crypto';
import {mkdir, writeFile as writeFsFile} from 'node:fs/promises';
import path from 'node:path';
import {createContext} from 'node:vm';

import type {
  ScriptCatalogCall,
  ScriptStep,
  ToolFileEdit,
} from '@n8n-werk/protocol';
import {z} from 'zod';

import type {Job} from '../../../execution/jobs.ts';
import {TOOL_OUTPUT_DIR, isToolOutput} from '../../../execution/tool-output.ts';
import {imageType, looksBinaryText} from '../../../shared/file-kind.ts';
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
import {listFiles} from './list-files.ts';
import {multiEdit} from './multi-edit.ts';
import {readFile} from './read-file.ts';
import {runCommandTool, settleStopped} from './run-command.ts';
import {
  DEFAULT_CONTEXT_MAX_RESULTS,
  MAX_SEARCH_CONTEXT,
  type LineRange,
  type ReadOptions,
  type SearchMatch,
  type SearchOptions,
  formatRipgrepError,
  isMissingPathError,
  parseRipgrepJsonContext,
  selectLines,
  sliceLineRanges,
} from './script/fs-helpers.ts';
import {
  INLINE_OUTPUT_BUDGET,
  MAX_OUTPUT_CHARS,
  formatBudgetedScriptOutput,
  safeStringify,
} from './script/output.ts';
import {
  normalizeShellCommand,
  parseCommandFooter,
  shellQuoteArg,
} from './script/shell-helpers.ts';
import {
  type PausableTimeout,
  clip,
  compileScript,
  createPausableTimeout,
  scriptErrorLocation,
  unwrapToolReturn,
} from './script/vm-helpers.ts';
import {search as searchTool} from './search.ts';
import type {ToolNamespace} from './tool-catalog.ts';
import {writeFile} from './write-file.ts';

export type {SearchMatch};

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_CALLS_PER_SCRIPT = 300;

const MAX_SCRIPT_STEPS = 64;

/** `run_script` step tool names that only read state without mutating workspace or external systems. */
const READ_ONLY_SCRIPT_STEPS: ReadonlySet<string> = new Set([
  'read_file',
  'list_files',
  'search',
  'read_history',
]);

const MAX_STEP_SUBJECT_CHARS = 256;
const MAX_STEP_OUTPUT_CHARS = 2_000;
const MAX_TRACE_OUTPUT_CHARS = 12_000;
/** How long before the script's own timeout a command it waits on moves to the background, so the timeout doesn't kill it. */
const DEADLINE_MARGIN_MS = 3_000;

/** `sh()`: a command still running at its timeout keeps running as a background job. */
const runCommandInScript = runCommandTool();

export interface RunScriptOptions {
  /** Deferred/catalog namespaces accessible via `call(ns, tool, args)` and `ns.tool(args)`. */
  namespaces?: readonly ToolNamespace[];
  /** Live lookup for namespaces that connect mid-turn. */
  liveNamespaces?: () => readonly ToolNamespace[];
  /** Optional shared session state object so `reloadTools()` preserves `state`. */
  state?: Record<string, unknown>;
  /** Optional shared background script registry so `reloadTools()` preserves running/completed background scripts. */
  bgScripts?: Map<string, BgScriptRecord>;
  /** Aborts all background scripts started by this session when fired (e.g. thread access narrowed). */
  bgSignal?: AbortSignal;
}

export interface BgScriptRecord {
  id: string;
  title: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  startedAt: number;
  endedAt?: number;
  calls: number;
  logs: string[];
  fileEdits: ToolFileEdit[];
  images: ToolImage[];
  detachedJobs: Job[];
  result?: unknown;
  error?: string;
  logFile: string;
  abort: AbortController;
  done: Promise<void>;
  notifyEnd: () => void;
}

const countLines = (s: string) =>
  s === '' ? 0 : s.replace(/\n$/, '').split('\n').length;

/**
 * Programmatic tool calling (`run_script`): runs an async JavaScript program in an isolated VM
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

  /** Fallback heap when invoked outside a Session (production Sessions pass `ctx.scriptState` across `reloadTools()`). */
  const fallbackState: Record<string, unknown> =
    options.state ?? Object.create(null);

  /** Fallback background scripts registry when invoked outside a Session (production Sessions pass `ctx.bgScripts` across `reloadTools()`). */
  const fallbackBgScripts =
    options.bgScripts ?? new Map<string, BgScriptRecord>();

  const currentByName = () => {
    const live = options.liveNamespaces?.();
    if (!live) return staticByName;
    const map = new Map(staticByName);
    for (const ns of live) map.set(ns.name, ns);

    return map;
  };

  return toolFromDef({
    description:
      'Run an async JavaScript program to execute multi-step coding, search, edit, shell, or MCP workflows in ONE step so large raw payloads never bloat context. ' +
      'All `fs.*`, `sh`, `call`, `bg.*`, and `history.*` helpers are async - always `await` them. Pure JS sandbox: no `process`, `fetch`, `require`, or `import` (use `sh()` for shell/env/network). Inside the script you have: ' +
      '`fs.list(dir?, glob?, {optional?}?)` -> Promise<string[] | null> (workspace-relative paths, e.g. `fs.list("src")` returns `["src/a.ts"]` - pass directly to `fs.read`/`fs.edit` without prepending `dir`; pass `{optional: true}` to return `null` if missing), ' +
      '`fs.read(path, {lineNumbers?, offset?, limit?, optional?}?)` -> Promise<string | null> (whole file by default, or capped under reviewProfile with a continuation log; 1-based line offset; pass `{optional: true}` to return `null` instead of throwing ENOENT), ' +
      '`fs.readRanges(path, [[start, end] | {start, end}, ...], {lineNumbers?, optional?}?)` -> Promise<Array<{start, end, text}> | null> (1-based line ranges; lineNumbers defaults to true), ' +
      '`fs.readImage(path)` -> Promise<{path, mediaType, bytes, summary}> (attaches PNG/JPEG/GIF/WebP to view), ' +
      '`fs.search(pattern, dir?, {glob?, ignoreCase?, literal?, maxResults?, filesOnly?, contextLines?, optional?}?)` -> Promise<Array<{path, line, text, context?: string}>> (or Promise<string[]> with filesOnly; contextLines defaults maxResults to 30; pass `{optional: true}` to return `[]` if `dir` is missing), ' +
      '`fs.edit(path, old_string, new_string, {replaceAll?}?)` -> Promise<{ok, path, output?, error?}> (never throws on mismatch; any failed edits are also returned in `failedEdits`), ' +
      '`fs.multiEdit(path, [{old_string, new_string, replace_all?}])` -> Promise<{ok, path, output?, error?}> (never throws on mismatch), ' +
      '`fs.batchEdit([{path, edits: [{old_string, new_string, replace_all?}]}])` -> Promise<{ok, applied, failed}> (preferred for multi-file edits), ' +
      '`fs.write(path, content)` -> Promise<string>, ' +
      "`sh(command | argv[], {cwd?, timeoutMs?}?)` -> Promise<{ok, exitCode, output, running?, job?}> (pass a string for shell syntax like pipes/redirects/`&&`, or a `string[]` argv like `sh(['gh', 'pr', 'create', '--body', body])` to pass variables/multi-line text safely without shell escaping — never `JSON.stringify` into a shell string; clean stdout/stderr; `ok` is `exitCode === 0`; " +
      "a command still running at timeoutMs (default: the script's remaining timeout_ms) or near the script's own timeout keeps running as a background job and returns `{running: true, job}` instead of being killed (check r.running before running dependent commands; any jobs left running are also listed in backgroundJobs): " +
      'for long test runs, builds and installs, wait on it with `bg.wait(job, ms)` in this or a later run_script rather than detaching with nohup or &), ' +
      '`call(namespace, tool, args)` (and shorthand `ns.tool(args)` for connected MCP servers, `mem`, and `werk` when available; use `call_tool` directly for built-in catalog namespaces like `browser` and `display`), ' +
      'persistent `state` object (kept in memory across `run_script` calls in this session), ' +
      "`bg.{list, status, wait, stop}` for background scripts and sh() jobs (`bg.wait(id, ms?)` returns a job's {status, exitCode, output since last read}), " +
      '`history.{list({turn?, threadId?, offset?, limit?, tail?}), search(pattern, {threadId?, role?, tool?, newestFirst?, limit?}), read({turn?, toolCallId?, steps?, threadId?, includeToolResults?})}` for compacted/past thread history (`history.read({toolCallId})` returns raw `{turn, step, toolCallId, tool, input, output}`), ' +
      '`log(...args)`, and `Promise.all(...)`. ' +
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
        .optional()
        .describe(
          'Async JS function body (top-level `await` and `return` supported). Return a compact object/array/string. Optional when `files` is provided.',
        ),
      files: z
        .array(
          z.object({
            path: z.string().min(1),
            content: z.string(),
          }),
        )
        .optional()
        .describe(
          'Optional list of `{path, content}` files to write verbatim before running `code`. Prefer this over template-literal `fs.write` for files containing backticks, `${...}`, or large TSX/HTML/JS blocks.',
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
      {
        title,
        code = '',
        files,
        timeout_ms = DEFAULT_TIMEOUT_MS,
        background = false,
      },
      ctx,
    ) {
      const hasFiles = Boolean(files && files.length > 0);

      if (!code.trim() && !hasFiles) {
        return fail('run_script requires non-empty code or files.');
      }

      const sessionState: Record<string, unknown> =
        options.state ?? ctx.scriptState ?? fallbackState;

      const bgScripts = options.bgScripts ?? ctx.bgScripts ?? fallbackBgScripts;

      const scriptSteps: ScriptStep[] = [];
      let scriptStepCount = 0;
      const scriptCatalogCalls: ScriptCatalogCall[] = [];
      const scriptSearches: string[] = [];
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
        if (!files.length || remainingOutput <= 0) return;
        const limit = Math.min(MAX_STEP_OUTPUT_CHARS, remainingOutput);
        const kept: string[] = [];
        let used = 0;

        for (const file of files) {
          const next = used + (kept.length ? 1 : 0) + file.length;
          if (next > limit) break;
          kept.push(file);
          used = next;
        }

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
          if (scriptStepCount < MAX_CALLS_PER_SCRIPT) {
            scriptStepCount += 1;
          }

          const label = subject(args);
          const subjectText =
            typeof label === 'string'
              ? clip(label, MAX_STEP_SUBJECT_CHARS)
              : '';

          const step: ScriptStep | undefined =
            scriptSteps.length < MAX_SCRIPT_STEPS
              ? {
                  tool,
                  subject: subjectText,
                  status: 'running',
                }
              : undefined;

          if (step) scriptSteps.push(step);

          try {
            const result = await fn(...args);

            if (step) {
              step.status = 'ok';
              finish?.(step, result);
            }

            return result;
          } catch (err) {
            if (step) {
              step.status = err instanceof StepDeniedError ? 'denied' : 'error';
            }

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
        failedEdits: Array<{path: string; error: string}> = [],
        /** Pausable timeout controller for foreground scripts; background scripts have none. */
        timeoutControl?: PausableTimeout,
        /** Jobs detached by `sh()` during this script, so timeouts/returns/errors never hide them. */
        detachedJobs: Job[] = [],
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

        const checkAborted = () => {
          if (scriptSignal.aborted) {
            throw new Error('run_script aborted');
          }
        };

        /**
         * Races an approval wait against scriptSignal so turn abort or bg.stop()
         * cancels immediately even while the script timeout is paused on approval.
         */
        const awaitWithAbort = <T>(promise: Promise<T>): Promise<T> => {
          checkAborted();

          return new Promise<T>((resolve, reject) => {
            const onAbort = () => reject(new Error('run_script aborted'));
            scriptSignal.addEventListener('abort', onAbort, {once: true});
            promise.then(
              val => {
                scriptSignal.removeEventListener('abort', onAbort);

                if (scriptSignal.aborted) {
                  reject(new Error('run_script aborted'));

                  return;
                }

                resolve(val);
              },
              err => {
                scriptSignal.removeEventListener('abort', onAbort);
                reject(err);
              },
            );
          });
        };

        const withApprovalPause = <T>(fn: () => Promise<T>): Promise<T> => {
          checkAborted();
          timeoutControl?.pause();

          return awaitWithAbort(fn()).finally(() => {
            timeoutControl?.resume();
          });
        };

        const wrappedAuthorizeTool: RunContext['authorizeTool'] =
          ctx.authorizeTool
            ? (nestedDef, nestedInput, nestedToolName, opts) =>
                awaitWithAbort(
                  ctx.authorizeTool!(nestedDef, nestedInput, nestedToolName, {
                    signal: opts?.signal ?? scriptSignal,
                    onWait: opts?.onWait ?? withApprovalPause,
                  }),
                )
            : undefined;

        const wrappedAskApproval: RunContext['askApproval'] = ctx.askApproval
          ? (gate, opts) =>
              awaitWithAbort(
                ctx.askApproval!(gate, {
                  signal: opts?.signal ?? scriptSignal,
                  onWait: opts?.onWait ?? withApprovalPause,
                }),
              )
          : undefined;

        // Only sh() gets the thread's jobs (see shCtx); nested catalog tools run without them.
        const scriptCtx: RunContext = {
          ...ctx,
          signal: scriptSignal,
          jobs: undefined,
          onOutput: onOutput ?? (() => {}),
          ...(wrappedAuthorizeTool && {authorizeTool: wrappedAuthorizeTool}),
          ...(wrappedAskApproval && {askApproval: wrappedAskApproval}),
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

        const isBackground = timeoutControl === undefined;
        // Scale the deadline reserve for short scripts (timeout_ms down to 1s) so they can still start a command,
        // while normal scripts keep the full DEADLINE_MARGIN_MS buffer.
        const deadlineMargin = Math.min(
          DEADLINE_MARGIN_MS,
          Math.max(0, Math.floor((timeout_ms - 1000) / 2)),
        );

        const minShRemaining = Math.min(1000, Math.floor(timeout_ms / 2));

        /** Raw time left before the script's timeout, less a margin; Infinity for background scripts. */
        const rawTimeLeft = () =>
          timeoutControl === undefined
            ? Infinity
            : timeoutControl.timeRemainingMs() - deadlineMargin;

        /** Time left before the script's timeout, less a margin, clamped to 1s for waits; Infinity for background scripts. */
        const timeLeft = () => Math.max(1000, rawTimeLeft());

        // Return early at most once per script for a pending user steer so a tight retry loop
        // (e.g. while ((await bg.wait(id)).status === 'running') {}) cannot spin-block the host event loop.
        let steerNotified = false;
        const yieldMacrotask = () =>
          new Promise<void>(resolve => setTimeout(resolve, 0));

        const bumpCalls = () => {
          checkAborted();
          onCall();
        };

        const authorizeNestedTool = async (
          tool: Tool,
          parsedInput: unknown,
          name: string,
          baseCtx: RunContext = scriptCtx,
          requireWriteAuth = false,
        ): Promise<RunContext> => {
          if (baseCtx.authorizeTool) {
            const auth = await baseCtx.authorizeTool(tool, parsedInput, name);

            if ('refused' in auth) {
              throw new StepDeniedError(auth.refused.reason);
            }

            return auth.approved
              ? {...baseCtx, approved: auth.approved}
              : baseCtx;
          }

          if (
            requireWriteAuth ||
            tool.policy.paths ||
            tool.policy.approval ||
            !tool.policy.readOnly
          ) {
            throw new StepDeniedError(
              `Tool ${name} requires approval and cannot run without session authorization`,
            );
          }

          return baseCtx;
        };

        const authorizeAndRun = async (
          tool: Tool,
          name: string,
          rawInput: Record<string, unknown>,
          requireWriteAuth = false,
          baseCtx: RunContext = scriptCtx,
          transformInputAfterAuth?: (
            input: Record<string, unknown>,
          ) => Record<string, unknown>,
        ) => {
          const parsed = tool.spec.parse(rawInput);

          if (!parsed.ok) {
            throw new Error(`Invalid arguments for ${name}: ${parsed.error}`);
          }

          const nestedCtx = await authorizeNestedTool(
            tool,
            parsed.input,
            name,
            baseCtx,
            requireWriteAuth,
          );

          checkAborted();

          const finalInput = transformInputAfterAuth
            ? transformInputAfterAuth(parsed.input as Record<string, unknown>)
            : parsed.input;

          return tool.run(finalInput, nestedCtx);
        };

        const runNamespaceTool = async (
          namespace: string,
          toolName: string,
          args: Record<string, unknown> = {},
        ): Promise<unknown> => {
          bumpCalls();
          const target =
            typeof namespace === 'string' && typeof toolName === 'string'
              ? clip(`${namespace}.${toolName}`, MAX_STEP_SUBJECT_CHARS)
              : '';

          const catalogEntry: ScriptCatalogCall | undefined = !background
            ? {target, status: 'error'}
            : undefined;

          if (catalogEntry) scriptCatalogCalls.push(catalogEntry);

          try {
            const byName = currentByName();
            const ns =
              byName.get(namespace) ??
              [...byName.values()].find(n => n.aliases?.includes(namespace));

            if (!ns) {
              throw new Error(
                `Unknown namespace "${namespace}". Available: ${[...currentByName().keys()].join(', ') || '(none)'}. For built-in catalog namespaces (e.g. browser, display, werk), use call_tool directly.`,
              );
            }

            if (ns.ready) await ns.ready();
            const canonicalTool = ns.toolAliases?.[toolName] ?? toolName;
            const tool = ns.tools[canonicalTool];

            if (!tool || typeof tool.run !== 'function') {
              throw new Error(
                `Unknown tool "${toolName}" in namespace "${namespace}". Available: ${Object.keys(ns.tools).join(', ')}`,
              );
            }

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

            const nestedCtx = await authorizeNestedTool(
              tool,
              parsed.input,
              ns.displayName?.(toolName) ?? `${namespace}.${toolName}`,
              scriptCtx,
            );

            const raw = await track(`${namespace}.${toolName}`, () =>
              tool.run(parsed.input, nestedCtx),
            );

            if (!raw.ok && raw.meta?.denied) {
              throw new StepDeniedError(raw.output || raw.summary);
            }

            if (raw.images?.length) {
              images.push(...raw.images);
            }

            const unwrapped = unwrapToolReturn(raw);
            if (catalogEntry) catalogEntry.status = 'ok';

            return unwrapped;
          } catch (err) {
            if (catalogEntry) {
              catalogEntry.status =
                err instanceof StepDeniedError ? 'denied' : 'error';
            }

            throw err;
          }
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
            list: async (
              dir?: string,
              globOrOpts?: string | {optional?: boolean},
              optsArg?: {optional?: boolean},
            ): Promise<string[] | null> => {
              bumpCalls();
              const glob =
                typeof globOrOpts === 'string' ? globOrOpts : undefined;

              const optional =
                (typeof globOrOpts === 'object' && globOrOpts !== null
                  ? globOrOpts.optional
                  : optsArg?.optional) ?? false;

              let res: Awaited<ReturnType<typeof authorizeAndRun>>;

              try {
                res = await authorizeAndRun(listFiles, 'list_files', {
                  ...(dir !== undefined ? {path: dir} : {}),
                  ...(glob !== undefined ? {glob} : {}),
                });
              } catch (err) {
                if (optional && isMissingPathError(err)) return null;
                throw err;
              }

              if (!res.ok) {
                if (optional && isMissingPathError(res.output)) return null;
                throw new Error(res.output);
              }

              const cleanDir = dir
                ? dir.replace(/^\.\//, '').replace(/\/+$/, '')
                : '';

              const prefix =
                cleanDir && cleanDir !== '.' && !path.isAbsolute(cleanDir)
                  ? `${cleanDir}/`
                  : '';

              return res.output
                .split('\n')
                .map(l => l.trim())
                .filter(
                  l => l && l !== '(no files)' && !l.startsWith('[Showing '),
                )
                .map(l =>
                  prefix && !l.startsWith(prefix) && !path.isAbsolute(l)
                    ? `${prefix}${l}`
                    : l,
                );
            },

            read: async (
              filePath: string,
              opts?: ReadOptions,
            ): Promise<string | null> => {
              bumpCalls();
              const normalizedOffset =
                opts?.offset !== undefined
                  ? Math.max(1, Math.floor(opts.offset))
                  : undefined;

              const rawLimit =
                opts?.limit ?? scriptCtx.reviewProfile?.readLines;

              const normalizedLimit =
                rawLimit !== undefined
                  ? Math.max(1, Math.floor(rawLimit))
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
                  `Invalid arguments for fs.read: ${parsed.error}`,
                );
              }

              await authorizeNestedTool(
                readFile,
                parsed.input,
                'read_file',
                scriptCtx,
              );

              let text: string;

              try {
                text = (await isToolOutput(
                  filePath,
                  scriptCtx.sandbox.toolOutputFiles,
                ))
                  ? await scriptCtx.sandbox.readAbsolute(filePath)
                  : await scriptCtx.sandbox.readFile(filePath);
              } catch (err) {
                if (opts?.optional && isMissingPathError(err)) return null;
                throw err;
              }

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

              const result = selectLines(text, {
                ...opts,
                ...(normalizedOffset !== undefined
                  ? {offset: normalizedOffset}
                  : {}),
                ...(normalizedLimit !== undefined
                  ? {limit: normalizedLimit}
                  : {}),
              });

              if (
                opts?.limit === undefined &&
                scriptCtx.reviewProfile?.readLines !== undefined &&
                normalizedLimit !== undefined
              ) {
                const totalLines = text.split('\n').length;
                const startLine = normalizedOffset ?? 1;
                const endLine = startLine + normalizedLimit - 1;

                if (totalLines > endLine && logs.length < 200) {
                  logs.push(
                    `[reviewProfile] fs.read(${JSON.stringify(filePath)}): returned lines ${startLine}-${endLine} of ${totalLines}; pass {offset: ${endLine + 1}, limit} to read more.`,
                  );
                }
              }

              if (!background && callCount === 1) {
                singleRead = {
                  path: filePath,
                  startLine: normalizedOffset ?? 1,
                  text: result,
                };
              }

              return result;
            },

            readRanges: async (
              filePath: string,
              ranges: ReadonlyArray<LineRange>,
              opts?: {lineNumbers?: boolean; optional?: boolean},
            ): Promise<Array<{
              start: number;
              end: number;
              text: string;
            }> | null> => {
              bumpCalls();

              if (!Array.isArray(ranges)) {
                throw new Error(
                  'fs.readRanges expects an array of [start, end] or {start, end} ranges.',
                );
              }

              const parsed = readFile.spec.parse({path: filePath});

              if (!parsed.ok) {
                throw new Error(
                  `Invalid arguments for fs.readRanges: ${parsed.error}`,
                );
              }

              await authorizeNestedTool(
                readFile,
                parsed.input,
                'read_file',
                scriptCtx,
              );

              let text: string;

              try {
                text = (await isToolOutput(
                  filePath,
                  scriptCtx.sandbox.toolOutputFiles,
                ))
                  ? await scriptCtx.sandbox.readAbsolute(filePath)
                  : await scriptCtx.sandbox.readFile(filePath);
              } catch (err) {
                if (opts?.optional && isMissingPathError(err)) return null;
                throw err;
              }

              if (looksBinaryText(text)) {
                throw new Error(`${filePath} is a binary file, not text.`);
              }

              return sliceLineRanges(text, ranges, opts?.lineNumbers ?? true);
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
              opts?: SearchOptions,
            ): Promise<SearchMatch[] | string[]> => {
              bumpCalls();
              const effectiveMaxResults =
                opts?.maxResults ?? scriptCtx.reviewProfile?.searchMatches;

              const reviewCappedSearch =
                opts?.maxResults === undefined &&
                scriptCtx.reviewProfile?.searchMatches !== undefined;

              const contextLines =
                opts?.contextLines !== undefined &&
                Number.isFinite(opts.contextLines)
                  ? Math.min(
                      MAX_SEARCH_CONTEXT,
                      Math.max(0, Math.floor(opts.contextLines)),
                    )
                  : 0;

              if (!background && scriptSearches.length < MAX_SCRIPT_STEPS) {
                scriptSearches.push(
                  JSON.stringify([
                    pattern,
                    dir,
                    opts?.glob ?? '',
                    Boolean(opts?.ignoreCase),
                    Boolean(opts?.literal),
                    Boolean(opts?.filesOnly),
                    contextLines,
                  ]),
                );
              }

              const parsed = searchTool.spec.parse({
                pattern,
                path: dir,
                ...(opts?.glob ? {glob: opts.glob} : {}),
                ...(opts?.ignoreCase ? {ignore_case: true} : {}),
                ...(opts?.literal ? {literal: true} : {}),
                ...(effectiveMaxResults !== undefined
                  ? {max_results: effectiveMaxResults}
                  : {}),
                ...(opts?.filesOnly ? {files_only: true} : {}),
              });

              if (!parsed.ok) {
                throw new Error(
                  `Invalid arguments for fs.search: ${parsed.error}`,
                );
              }

              await authorizeNestedTool(
                searchTool,
                parsed.input,
                'search',
                scriptCtx,
              );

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

              if (opts?.filesOnly) {
                const files: string[] = [];

                for (const {cwd, target, name} of targets) {
                  const r = await scriptCtx.sandbox.run(
                    'rg',
                    [...args, '-e', pattern, target],
                    {cwd, signal: scriptSignal},
                  );

                  if (r.exitCode === 1) continue;

                  if (r.exitCode !== 0) {
                    if (opts?.optional && isMissingPathError(r.stderr)) {
                      if (!r.stdout) continue;
                    } else {
                      throw new Error(
                        formatRipgrepError(r.stderr, r.exitCode, opts?.literal),
                      );
                    }
                  }

                  for (const line of r.stdout.split('\n')) {
                    const trimmed = line.trim().replace(/^\.\//, '');
                    if (!trimmed) continue;
                    files.push(multi && name ? `${name}/${trimmed}` : trimmed);

                    if (
                      effectiveMaxResults !== undefined &&
                      files.length > effectiveMaxResults
                    ) {
                      if (reviewCappedSearch && logs.length < 200) {
                        logs.push(
                          `[reviewProfile] fs.search(${JSON.stringify(pattern)}): capped at ${effectiveMaxResults} files; pass {maxResults} or narrow the directory/glob for more.`,
                        );
                      }

                      return files.slice(0, effectiveMaxResults);
                    }
                  }
                }

                return files;
              }

              const contextMaxResults =
                contextLines > 0 && effectiveMaxResults === undefined
                  ? DEFAULT_CONTEXT_MAX_RESULTS
                  : effectiveMaxResults;

              const matches: SearchMatch[] = [];

              for (const {cwd, target, name} of targets) {
                const runArgs =
                  contextLines > 0
                    ? [
                        '--json',
                        '-C',
                        String(contextLines),
                        '-g',
                        '!.git',
                        '--hidden',
                        ...(opts?.ignoreCase ? ['-i'] : []),
                        ...(opts?.literal ? ['-F'] : []),
                        ...(opts?.glob ? ['-g', opts.glob] : []),
                        '-e',
                        pattern,
                        target,
                      ]
                    : [...args, '-e', pattern, target];

                const r = await scriptCtx.sandbox.run('rg', runArgs, {
                  cwd,
                  signal: scriptSignal,
                });

                if (r.exitCode === 1) continue;

                if (r.exitCode !== 0) {
                  if (opts?.optional && isMissingPathError(r.stderr)) {
                    if (!r.stdout) continue;
                  } else {
                    throw new Error(
                      formatRipgrepError(r.stderr, r.exitCode, opts?.literal),
                    );
                  }
                }

                if (contextLines > 0) {
                  for (const entry of parseRipgrepJsonContext(
                    r.stdout,
                    multi,
                    name,
                    contextLines,
                  )) {
                    matches.push(entry);

                    if (
                      contextMaxResults !== undefined &&
                      matches.length > contextMaxResults
                    ) {
                      if (reviewCappedSearch && logs.length < 200) {
                        logs.push(
                          `[reviewProfile] fs.search(${JSON.stringify(pattern)}): capped at ${contextMaxResults} matches; pass {maxResults} or narrow the directory/glob for more.`,
                        );
                      }

                      return matches.slice(0, contextMaxResults);
                    }
                  }

                  continue;
                }

                for (const rawLine of r.stdout.split('\n')) {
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
                    effectiveMaxResults !== undefined &&
                    matches.length > effectiveMaxResults
                  ) {
                    if (reviewCappedSearch && logs.length < 200) {
                      logs.push(
                        `[reviewProfile] fs.search(${JSON.stringify(pattern)}): capped at ${effectiveMaxResults} matches; pass {maxResults} or narrow the directory/glob for more.`,
                      );
                    }

                    return matches.slice(0, effectiveMaxResults);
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
                step.count = files?.length ?? 0;
                if (files) captureListOutput(step, files);
              },
            ),
            read: traced('read_file', fsOps.read, undefined, (step, text) => {
              step.count = text
                ? (text.match(/\n/g)?.length ?? 0) +
                  (text.endsWith('\n') ? 0 : 1)
                : 0;
            }),
            readRanges: traced(
              'read_file',
              fsOps.readRanges,
              ([filePath]) => filePath,
              (step, ranges) => {
                step.count = ranges?.length ?? 0;
              },
            ),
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
                    failed.push({
                      path: entry.path,
                      error: err instanceof Error ? err.message : String(err),
                    });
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
          const label = `sh(${cmd.length > 48 ? `${cmd.slice(0, 48)}…` : cmd})`;

          // Capture the caller's requested timeout once so mutating opts while approval is pending
          // cannot bypass schema validation.
          const requestedTimeoutMs = opts?.timeoutMs;

          // With jobs, refuse to start a new command in the last few seconds before the script's timeout (which
          // would immediately detach as an accidental background job), and honor the script's remaining budget when
          // the caller didn't pass a shorter per-command timeoutMs.
          const computeShTimeout = (): number | undefined => {
            if (!ctx.jobs) return requestedTimeoutMs;
            const remaining = rawTimeLeft();

            if (remaining < minShRemaining) {
              throw new Error(
                'Not enough time left before run_script timeout_ms to start another command; return what you have and continue in the next step.',
              );
            }

            const requested =
              requestedTimeoutMs ??
              (Number.isFinite(remaining) ? remaining : DEFAULT_TIMEOUT_MS);

            return Math.floor(Math.max(1000, Math.min(requested, remaining)));
          };

          // Validate budget before prompting so we never show an approval card for a command that can't start,
          // then recompute timeout_ms after approval resolves using the fresh post-approval remaining budget.
          const preAuthTimeoutMs = computeShTimeout();

          const res = await track(label, () =>
            authorizeAndRun(
              runCommandInScript,
              'run_command',
              {
                command: cmd,
                ...(opts?.cwd !== undefined ? {cwd: opts.cwd} : {}),
                ...(preAuthTimeoutMs !== undefined
                  ? {timeout_ms: preAuthTimeoutMs}
                  : {}),
              },
              true,
              shCtx,
              input => {
                const postAuthTimeoutMs = computeShTimeout();

                return postAuthTimeoutMs !== undefined
                  ? {...input, timeout_ms: postAuthTimeoutMs}
                  : input;
              },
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
          const parsedFooter = parseCommandFooter(res.output);

          return {
            ok: res.ok && exitCode === 0,
            exitCode,
            output: parsedFooter.output,
            ...(parsedFooter.sandboxHint
              ? {sandboxHint: parsedFooter.sandboxHint}
              : {}),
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

        const stopBgScript = async (s: BgScriptRecord) => {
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
            s.notifyEnd();
          }

          const backgroundJobs = scriptDetachedJobs(s);

          return {
            id: s.id,
            status: s.status,
            ...(backgroundJobs.length > 0 ? {backgroundJobs} : {}),
          };
        };

        const bgApi = Object.freeze(
          Object.assign(Object.create(null) as Record<string, unknown>, {
            list: guarded(async () => {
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
            }),
            status: guarded(async (id: string) => {
              usedJobs = true;

              if (isJobId(id)) {
                const job = jobFor(id);

                return jobView(job, job.last(2_000));
              }

              const s = bgScripts.get(id);
              if (!s)
                throw new Error(
                  `Unknown background script "${id}" (if it was started before an app restart or settings change, it is no longer running).`,
                );
              if (s.fileEdits.length) fileEdits.push(...s.fileEdits.splice(0));
              if (s.images.length) images.push(...s.images.splice(0));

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
            }),
            wait: traced(
              'bg_wait',
              async (id: string, waitMs: number = 60_000) => {
                usedJobs = true;
                if (isJobId(id)) return waitJob(id, waitMs);
                const s = bgScripts.get(id);
                if (!s)
                  throw new Error(
                    `Unknown background script "${id}" (if it was started before an app restart or settings change, it is no longer running).`,
                  );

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
            stop: guarded(async (id: string) => {
              usedJobs = true;

              if (!background) {
                if (scriptStepCount < MAX_CALLS_PER_SCRIPT) {
                  scriptStepCount += 1;
                }

                if (scriptSteps.length < MAX_SCRIPT_STEPS) {
                  scriptSteps.push({
                    tool: 'bg_stop',
                    subject: clip(String(id), MAX_STEP_SUBJECT_CHARS),
                    status: 'ok',
                  });
                }
              }

              if (isJobId(id)) return stopJob(id);
              const s = bgScripts.get(id);
              if (!s)
                throw new Error(
                  `Unknown background script "${id}" (if it was started before an app restart or settings change, it is no longer running).`,
                );

              return stopBgScript(s);
            }),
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

        const globals: Record<string, unknown> = Object.assign(
          Object.create(null) as Record<string, unknown>,
          {
            call: callNamespaceTool,
            fs: fsApi,
            sh: shFn,
            bg: bgApi,
            ...(historyApi ? {history: historyApi} : {}),
            state: sessionState,
            log: logFn,
            setTimeout,
            clearTimeout,
            Buffer,
            atob,
            btoa,
            TextEncoder,
            TextDecoder,
            URL,
            URLSearchParams,
            structuredClone,
            console: Object.freeze(
              Object.assign(Object.create(null) as Record<string, unknown>, {
                log: logFn,
                warn: logFn,
                error: logFn,
              }),
            ),
          },
        );

        const bindNamespaceGlobal = (name: string) => {
          if (/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name) && !(name in globals)) {
            globals[name] = new Proxy(
              Object.create(null) as Record<string, unknown>,
              {
                get(_target, prop) {
                  if (typeof prop !== 'string') return undefined;

                  return (args?: Record<string, unknown>) =>
                    callNamespaceTool(name, prop, args ?? {});
                },
              },
            );
          }
        };

        for (const ns of currentByName().values()) {
          bindNamespaceGlobal(ns.name);

          for (const alias of ns.aliases ?? []) {
            bindNamespaceGlobal(alias);
          }
        }

        const writtenFiles: string[] = [];

        if (files) {
          for (const entry of files) {
            checkAborted();
            await fsApi.write(entry.path, entry.content);
            writtenFiles.push(entry.path);
          }
        }

        if (!code.trim()) {
          return {written: writtenFiles};
        }

        const vmContext = createContext(globals);
        const wrapped = `(async () => {\n${code}\n})()`;
        checkAborted();
        const script = compileScript(wrapped);

        return script.runInContext(vmContext, {
          timeout: Math.min(timeout_ms, 5_000),
        }) as Promise<unknown>;
      };

      if (background) {
        const scriptId = `scr_${randomBytes(3).toString('hex')}`;
        const logFile = path.join(
          TOOL_OUTPUT_DIR,
          `${scriptId}-${randomBytes(12).toString('hex')}.json`,
        );

        const abort = new AbortController();
        const bgSignal = options.bgSignal ?? ctx.bgSignal;
        let ended = false;

        const stopScript = () => {
          if (record.status === 'running') {
            record.status = 'stopped';
            record.endedAt = Date.now();
          }

          abort.abort();
          notifyEnd();
        };

        const notifyEnd = () => {
          if (ended) return;
          ended = true;
          bgSignal?.removeEventListener('abort', onBgAbort);
          ctx.onBgScript?.('end', stopScript);
        };

        function onBgAbort() {
          stopScript();
        }

        if (bgSignal?.aborted) {
          abort.abort();
        } else {
          bgSignal?.addEventListener('abort', onBgAbort, {once: true});
        }

        const record: BgScriptRecord = {
          id: scriptId,
          title,
          status: 'running',
          startedAt: Date.now(),
          calls: 0,
          logs: [],
          fileEdits: [],
          images: [],
          detachedJobs: [],
          logFile,
          abort,
          done: Promise.resolve(),
          notifyEnd,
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

        if (bgSignal?.aborted) {
          ended = true;
        } else {
          ctx.onBgScript?.('start', stopScript);
        }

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
          [],
          undefined,
          record.detachedJobs,
        )
          .then(
            async value => {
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
          )
          .finally(() => {
            notifyEnd();
          });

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
      const failedEdits: Array<{path: string; error: string}> = [];
      const images: ToolImage[] = [];

      // Pending operations can settle after timeout or a parallel rejection.
      const metadata = (spill?: ToolSpillHint, value?: unknown) => {
        if (
          !scriptSteps.length &&
          !scriptStepCount &&
          !scriptCatalogCalls.length &&
          !fileEdits.length &&
          !spill
        ) {
          return {};
        }

        const meta: ToolResultMeta = {};
        if (spill) meta.spill = spill;
        if (fileEdits.length) meta.fileEdits = fileEdits;

        if (scriptSearches.length) {
          meta.scriptSearches = [...scriptSearches];
        }

        if (scriptStepCount > 0 || scriptCatalogCalls.length > 0) {
          meta.scriptTelemetry = {
            stepCount: scriptStepCount,
            catalogCalls: scriptCatalogCalls.map(entry => ({...entry})),
          };
        }

        if (scriptSteps.length) {
          meta.scriptSteps = scriptSteps.map(step => ({...step}));

          if (
            !fileEdits.length &&
            callCount <= MAX_SCRIPT_STEPS &&
            scriptSteps.every(step => READ_ONLY_SCRIPT_STEPS.has(step.tool))
          ) {
            meta.readOnly = true;
          }
        }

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

      let timedOut = false;
      let settled = false;
      let resolveTimeout: (() => void) | undefined;
      let rejectAbort: ((err: Error) => void) | undefined;
      const timeoutRace = new Promise<undefined>((resolve, reject) => {
        resolveTimeout = () => resolve(undefined);
        rejectAbort = reject;
      });

      const timeoutControl = createPausableTimeout(timeout_ms, () => {
        timedOut = true;
        runAbort.abort();
        resolveTimeout?.();
      });

      const onRaceAbort = () => {
        timeoutControl.stop();
        rejectAbort?.(new Error('run_script aborted'));
      };

      ctx.signal.addEventListener('abort', onRaceAbort, {once: true});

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
          timeoutControl,
          detachedJobs,
        );

        const value = await Promise.race([promise, timeoutRace]);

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
            logs,
            meta: {calls: callCount, durationMs},
          };

          const res = ok(
            safeStringify(payload),
            `${title} (timed out after ${durationMs}ms, ${callCount} calls)`,
          );

          return {
            ...res,
            ...metadata({maxChars: MAX_OUTPUT_CHARS}),
            ...(images.length ? {images} : {}),
          };
        }

        const formatted = formatBudgetedScriptOutput(
          {
            result: value,
            backgroundJobs,
            failedEdits,
            logs,
            meta: {calls: callCount, durationMs},
          },
          sessionState,
        );

        const res = ok(
          formatted.rawText,
          `${title} (${callCount} calls, ${durationMs}ms)`,
        );

        return {
          ...res,
          ...metadata(
            {
              maxChars: INLINE_OUTPUT_BUDGET,
              ...(formatted.previewText !== undefined
                ? {previewText: formatted.previewText}
                : {}),
            },
            value,
          ),
          ...(images.length ? {images} : {}),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const loc = scriptErrorLocation(err);
        const appliedPaths = [...new Set(fileEdits.map(e => e.path))];
        const appliedTail = appliedPaths.length
          ? `\nEdits already applied to disk before error (${appliedPaths.length} ${appliedPaths.length === 1 ? 'file' : 'files'}): ${appliedPaths.join(', ')}`
          : '';

        const backgroundJobs = runningDetachedJobs();
        const jobsTail = backgroundJobs.length
          ? `\nBackground commands still running from this script (${backgroundJobs.length}) — wait with bg.wait(id) or stop with bg.stop(id):\n${backgroundJobs.map(j => `- ${j.id}: \`${j.command}\``).join('\n')}`
          : '';

        const logTail = logs.length
          ? `\nLogs before error:\n${logs.join('\n')}`
          : '';

        const res = fail(
          `run_script failed (${title}): ${msg}${loc}${appliedTail}${jobsTail}${logTail}`,
        );

        return {...res, ...metadata()};
      } finally {
        settled = true;
        runAbort.abort();
        timeoutControl.stop();
        ctx.signal.removeEventListener('abort', onParentAbort);
        ctx.signal.removeEventListener('abort', onRaceAbort);
      }
    },
  });
}
