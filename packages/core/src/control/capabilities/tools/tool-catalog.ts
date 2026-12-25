import {CALL_TOOL, FIND_TOOLS} from '@n8n-werk/protocol';
import {z} from 'zod';

import type {CatalogEntry} from '../../../intelligence/context/catalog.ts';
import {rankBM25} from '../../../shared/bm25.ts';
import {errorMessage} from '../../../shared/errors.ts';
import {unlessAborted} from '../../../shared/signal.ts';
import {decideMcp} from '../../policy/approval-policy.ts';
import {
  clip,
  toolFromDef,
  fail,
  ok,
  type Tool,
  type ToolDisplay,
  type ToolResult,
} from './define-tool.ts';
import type {Tools} from './registry.ts';

/**
 * Tools that are loaded only when the model asks for them: the catalog in the context names them, `find_tools` gives
 * their schemas, and `call_tool` runs them. Each MCP server is one namespace; n8n Werk's own deferred tools are another.
 */
export interface ToolNamespace extends CatalogEntry {
  /** How to use its tools, given with the first lookup on it rather than in every request. */
  instructions?: string;
  /** Explicit grants name native tools, not normalized transcript aliases. */
  exactNames?: boolean;
  /** Legacy namespace aliases accepted by `find_tools`/`call_tool` without being advertised in the catalog. */
  aliases?: readonly string[];
  /** Legacy tool-name aliases (oldName -> canonicalName) accepted silently within this namespace. */
  toolAliases?: Readonly<Record<string, string>>;
  /** By the name the model passes to `call_tool`. */
  tools: Tools;
  /** The name a call shows under in transcripts; the tool's own name by default. */
  displayName?: (tool: string) => string;
  /**
   * For a namespace whose tools are still loading, e.g. an MCP server that's connecting: settles once `tools` is
   * complete. Lookups and calls on it wait for it.
   */
  ready?: () => Promise<void>;
  /** Why its tools aren't there, e.g. an MCP server that failed to start; undefined when nothing is wrong. */
  problem?: () => string | undefined;
  /** Recheck discovery on lookup. Don't force every server to re-list on a global search. */
  refresh?: (targeted: boolean) => Promise<void>;
}

/** A lookup listing this many tools or fewer gives their full schemas, saving the model a second lookup. */
const FULL_UP_TO = 8;
const BRIEF_CHARS = 160;
const MAX_INSTRUCTIONS = 20_000;
/** Most tools a keyword search returns, best matches first. */
const MAX_QUERY_RESULTS = FULL_UP_TO;

/** `find_tools` and `call_tool` over `namespaces`, plus any live namespaces that connect mid-turn. */
export function catalogTools(
  namespaces: readonly ToolNamespace[],
  live?: () => readonly ToolNamespace[],
): Tools {
  const staticByName = new Map(namespaces.map(ns => [ns.name, ns]));

  const currentByName = () => {
    if (!live) return staticByName;
    const map = new Map(staticByName);
    for (const ns of live()) map.set(ns.name, ns);

    return map;
  };

  const namespaceList = () =>
    [...currentByName().keys()].join(', ') || '(none)';

  /** Namespaces whose instructions the model already got from this session. */
  const instructed = new Set<string>();
  /** Namespaces whose tools have finished loading. */
  const loaded = new Set<ToolNamespace>(namespaces.filter(ns => !ns.ready));

  async function load(
    scope: readonly ToolNamespace[],
    signal: AbortSignal,
  ): Promise<void> {
    await Promise.all(
      scope.map(async ns => {
        if (loaded.has(ns) || !ns.ready) {
          loaded.add(ns);

          return;
        }

        await unlessAborted(ns.ready(), signal);
        loaded.add(ns);
      }),
    );
  }

  const resolveNamespace = (
    byName: Map<string, ToolNamespace>,
    name: string,
  ): ToolNamespace | undefined => {
    const direct = byName.get(name);
    if (direct) return direct;

    for (const ns of byName.values()) {
      if (ns.aliases?.includes(name)) return ns;
    }

    return undefined;
  };

  const namespaceOf = (input: unknown) => {
    const name = (input as {namespace?: unknown} | null)?.namespace;

    return typeof name === 'string'
      ? resolveNamespace(currentByName(), name)
      : undefined;
  };

  const stillLoading = (input: unknown) => {
    const ns = namespaceOf(input);

    return Boolean(ns && ns.ready && !loaded.has(ns));
  };

  /** Waits for the namespace a `call_tool` input names, if it's still loading. */
  async function loadFor(input: unknown, signal: AbortSignal): Promise<void> {
    const ns = namespaceOf(input);
    if (ns) await load([ns], signal);
  }

  const find = toolFromDef({
    description: `Look up tools from the tool catalog in the context: what they do and their input schemas. Look a tool up before calling it with ${CALL_TOOL}.
- namespace and tools: each named tool's full description and input schema. Name several at once when you'll need several.
- namespace alone: every tool in it, briefly.
- query, optionally with namespace: the tools that best match the keywords, e.g. "list open issues", best first.
- pattern, optionally with namespace: tools whose name or description matches the regular expression (case-insensitive).
A lookup that lists ${FULL_UP_TO} tools or fewer gives their full schemas. The first lookup on a namespace also gives its instructions, when it has any.`,
    readOnly: true,
    concurrent: true,
    schema: z.object({
      namespace: z
        .string()
        .optional()
        .describe('A namespace, as the catalog lists it'),
      tools: z
        .array(z.string())
        .optional()
        .describe('Tool names to get in full'),
      query: z
        .string()
        .optional()
        .describe(
          'Keywords for what you want to do, matched against names and descriptions',
        ),
      pattern: z
        .string()
        .optional()
        .describe(
          'Regular expression matched against tool names and descriptions',
        ),
    }),
    async run({namespace, tools, query, pattern}, {signal}) {
      const byName = currentByName();
      const scope =
        namespace === undefined
          ? [...byName.values()]
          : [resolveNamespace(byName, namespace)].filter(isDefined);

      if (scope.length === 0)
        return fail(
          `No namespace "${namespace}" in the catalog. Namespaces: ${namespaceList()}`,
        );
      await load(scope, signal);
      await unlessAborted(
        Promise.all(scope.map(ns => ns.refresh?.(namespace !== undefined))),
        signal,
      );

      if (
        !tools?.length &&
        !query?.trim() &&
        pattern === undefined &&
        namespace === undefined
      ) {
        return fail('Pass a namespace, tool names, a query or a pattern.');
      }

      const problems = scope.flatMap(ns =>
        Object.keys(ns.tools).length ? [] : (ns.problem?.() ?? []),
      );

      if (problems.length === scope.length) return fail(problems.join('\n'));

      const found: {ns: ToolNamespace; name: string; tool: Tool}[] = [];
      const notes: string[] = [];

      if (tools?.length) {
        for (const wanted of tools) {
          const hits = scope.flatMap(ns => {
            const name = findName(ns, wanted);

            return name ? [{ns, name, tool: ns.tools[name]!}] : [];
          });

          if (hits.length) found.push(...hits);
          else notes.push(missingTool(scope, wanted));
        }
      } else {
        let re: RegExp | undefined;

        if (pattern !== undefined) {
          try {
            re = new RegExp(pattern, 'i');
          } catch (err) {
            return fail(`Invalid pattern: ${errorMessage(err)}`);
          }
        }

        for (const ns of scope) {
          for (const [name, tool] of Object.entries(ns.tools)) {
            if (!re || re.test(name) || re.test(tool.spec.description))
              found.push({ns, name, tool});
          }
        }

        if (query?.trim()) {
          const ranked = rank(query, found).slice(0, MAX_QUERY_RESULTS);
          found.splice(0, found.length, ...ranked);
        }

        const asked = [
          query?.trim() && `"${query.trim()}"`,
          pattern !== undefined && `/${pattern}/`,
        ].filter(Boolean);

        if (found.length === 0)
          notes.push(
            `No tools match ${asked.join(' and ')} in ${scope.map(ns => ns.name).join(', ')}.`,
          );
      }

      if (found.length === 0) notes.push(...problems);

      const full = Boolean(tools?.length) || found.length <= FULL_UP_TO;
      const sections: string[] = [];

      for (const ns of new Set(found.map(f => f.ns))) {
        const own = found.filter(f => f.ns === ns);
        const parts = [`# ${ns.name}`];

        if (ns.instructions && !instructed.has(ns.name)) {
          instructed.add(ns.name);
          parts.push(
            `## How to use ${ns.name}\n${clip(ns.instructions, MAX_INSTRUCTIONS)}`,
          );
        }

        parts.push(
          full
            ? own.map(f => describeFull(f.name, f.tool)).join('\n\n')
            : own.map(f => describeBrief(f.name, f.tool)).join('\n'),
        );

        sections.push(parts.join('\n\n'));
      }

      if (found.length && !full)
        sections.push(
          `Get a tool's input schema with ${FIND_TOOLS}'s tools before calling it.`,
        );
      const output = [...sections, ...notes].join('\n\n');
      const what = tools?.length
        ? tools.join(', ')
        : query?.trim()
          ? `"${query.trim()}"`
          : pattern !== undefined
            ? `/${pattern}/`
            : `${namespace}'s tools`;

      return found.length ? ok(output, `Looked up ${what}`) : fail(output);
    },
  });

  /**
   * The tool a `call_tool` input names, worked out once per call: the session hands the same input to display,
   * approval, paths and run.
   */
  const resolved = new WeakMap<object, Target>();

  function resolve(input: unknown): Target {
    if (!input || typeof input !== 'object')
      return {ok: false, error: 'Expected an object.'};
    let target = resolved.get(input);

    if (!target) {
      target = resolveTarget(input as Record<string, unknown>);
      // A namespace still loading may yet have the tool.
      if (target.ok || !stillLoading(input)) resolved.set(input, target);
    }

    return target;
  }

  /** The tool a `call_tool` input names, its arguments, and those as the tool parsed them. */
  function resolveTarget(input: Record<string, unknown>): Target {
    const {namespace, tool, arguments: rawArgs} = input;

    if (typeof namespace !== 'string' || typeof tool !== 'string') {
      return {ok: false, error: 'Pass the namespace and tool to call.'};
    }

    const ns = resolveNamespace(currentByName(), namespace);
    if (!ns)
      return {
        ok: false,
        error: `No namespace "${namespace}" in the catalog. Namespaces: ${namespaceList()}`,
      };
    const name = findName(ns, tool);
    if (!name)
      return {ok: false, error: ns.problem?.() ?? missingTool([ns], tool)};
    const def = ns.tools[name]!;
    const raw = parseArgs(rawArgs);

    if (!raw) {
      return {
        ok: false,
        error: `arguments must be an object matching ${name}'s input schema.\n${schemaOf(def)}`,
        schemaShown: true,
      };
    }

    return {ok: true, ns, name, tool: def, raw, parsed: def.spec.parse(raw)};
  }

  const call = toolFromDef({
    description: `Call a tool from the tool catalog in the context. Get its input schema with ${FIND_TOOLS} first, and pass its input as arguments.`,
    schema: z.object({
      namespace: z
        .string()
        .describe("The tool's namespace, as the catalog lists it"),
      tool: z.string().describe("The tool's name"),
      arguments: z
        .union([z.record(z.string(), z.unknown()), z.string()])
        .optional()
        .describe("The tool's input, matching its input schema"),
    }),
    concurrent(input, ctx) {
      if (stillLoading(input)) return false;
      const target = resolve(input);
      if (!target.ok || !target.parsed.ok) return false;
      const {concurrent, readOnly} = target.tool.policy;

      if (typeof concurrent === 'function') {
        try {
          if (concurrent(target.parsed.input, ctx)) return true;
        } catch {
          return false;
        }
      } else if (concurrent) {
        return true;
      }

      return (
        Boolean(readOnly) &&
        decideMcp(ctx.policy, true, ctx.parentPolicy) === 'allow'
      );
    },
    display(input): ToolDisplay | undefined {
      const target = resolve(input);
      if (!target.ok) return undefined;

      return {
        tool: target.ns.displayName?.(target.name) ?? target.name,
        input: target.raw,
      };
    },
    // The tool's own approval, so the user is asked about it as if the model had called it directly.
    async approval(input, ctx) {
      await loadFor(input, ctx.signal);
      const target = resolve(input);
      if (!target.ok || !target.parsed.ok || !target.tool.policy.approval)
        return null; // run says what's wrong

      return target.tool.policy.approval(target.parsed.input, ctx);
    },
    paths(input) {
      const target = resolve(input);
      if (!target.ok || !target.parsed.ok || !target.tool.policy.paths)
        return [];

      return target.tool.policy.paths(target.parsed.input);
    },
    async run(input, ctx) {
      await loadFor(input, ctx.signal);
      const target = resolve(input);

      if (!target.ok) {
        const result = fail(target.error);
        if (target.schemaShown) withSchema.add(result);

        return result;
      }

      // A wrong call comes back with the schema, so the model can fix it without another lookup.
      if (!target.parsed.ok) {
        return showsSchema(
          fail(
            `Invalid arguments for ${target.name}: ${target.parsed.error}\n${schemaOf(target.tool)}`,
          ),
        );
      }

      const result = await target.tool.run(target.parsed.input, ctx);

      // MCP tools leave checking their input to the server, which says so in its own words.
      if (
        !result.ok &&
        INPUT_ERROR.test(result.output) &&
        !withSchema.has(result)
      ) {
        const latest = target.ns.tools[target.name] ?? target.tool;

        return showsSchema({
          ...result,
          output: `${result.output}\n${schemaOf(latest)}`,
        });
      }

      // Only the tool that ran can say if this call was a read.
      const {readOnly, writes} = target.tool.policy;
      if (readOnly && !writes)
        return {...result, meta: {...result.meta, readOnly: true}};

      return result;
    },
  });

  return {[FIND_TOOLS]: find, [CALL_TOOL]: call};
}

/**
 * The namespaces with only their tools that read, each allowed to run without asking: what a subagent gets of the
 * connected services. It can't ask the user anything, so it gets no tool that would need to, and none that changes a
 * service. A namespace with no such tool is left out.
 */
export function readOnlyNamespaces(
  namespaces: readonly ToolNamespace[],
): ToolNamespace[] {
  return namespaces.flatMap(ns => {
    // Dynamic namespaces must be filtered again when their tools change.
    if (ns.ready || ns.refresh) {
      if (!ns.ready && !Object.values(ns.tools).some(t => t.policy.readOnly))
        return [];

      return [
        {
          ...ns,
          get tools() {
            const snapshot = {...ns, ready: undefined, refresh: undefined};

            return readOnlyNamespaces([snapshot])[0]?.tools ?? {};
          },
        },
      ];
    }

    const tools: Tools = {};

    for (const [name, tool] of Object.entries(ns.tools)) {
      if (!tool.policy.readOnly) continue;
      const approval = tool.policy.approval;

      tools[name] = {
        ...tool,
        policy: {
          ...tool.policy,
          ...(approval && {
            async approval(input, ctx) {
              const gate = await approval(input, ctx);

              return gate && {...gate, decision: 'allow'};
            },
          }),
        },
      };
    }

    return Object.keys(tools).length ? [{...ns, tools}] : [];
  });
}

/** A tool's name in the namespace, also as transcripts write MCP tools: `mcp__<server>__<tool>`. */
function findName(ns: ToolNamespace, wanted: string): string | undefined {
  if (Object.hasOwn(ns.tools, wanted)) return wanted;
  const aliased = ns.toolAliases?.[wanted];
  if (aliased && Object.hasOwn(ns.tools, aliased)) return aliased;
  if (ns.exactNames) return undefined;
  const bare = /^mcp__.+?__(.+)$/.exec(wanted)?.[1];
  if (bare && Object.hasOwn(ns.tools, bare)) return bare;
  // Display names replace characters providers don't allow in tool names.
  const norm = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_');

  return Object.keys(ns.tools).find(n => norm(n) === norm(bare ?? wanted));
}

function missingTool(scope: readonly ToolNamespace[], wanted: string): string {
  const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const needle = squash(wanted);
  const close = scope.flatMap(ns =>
    Object.keys(ns.tools)
      .filter(
        n =>
          needle && (squash(n).includes(needle) || needle.includes(squash(n))),
      )
      .map(n => (scope.length > 1 ? `${ns.name}/${n}` : n)),
  );

  const where = scope.length === 1 ? ` in ${scope[0]!.name}` : '';

  return `No tool "${wanted}"${where}.${close.length ? ` Did you mean: ${close.slice(0, 8).join(', ')}?` : ''}`;
}

function parseArgs(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return {};
  let value = raw;

  if (typeof raw === 'string') {
    // Some models send the arguments as a JSON string.
    try {
      value = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      return undefined;
    }
  }

  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Errors that are about the arguments, as servers word them. */
const INPUT_ERROR =
  /invalid (argument|param|input)|validation|required (field|property|parameter)|missing (required|argument|param)|unexpected (key|property|field)|expected .* (received|got)|-32602/i;

/** What `call_tool` resolved an input to, or why it couldn't. */
type Target =
  | {
      ok: true;
      ns: ToolNamespace;
      name: string;
      tool: Tool;
      raw: Record<string, unknown>;
      parsed: ReturnType<Tool['spec']['parse']>;
    }
  | {ok: false; error: string; schemaShown?: true};

/** Results whose output already ends with the called tool's input schema, so a nested `call_tool` doesn't add it twice. */
const withSchema = new WeakSet<ToolResult>();

function showsSchema(result: ToolResult): ToolResult {
  withSchema.add(result);

  return result;
}

const schemaOf = (tool: Tool) =>
  `Input schema: ${JSON.stringify(tool.spec.jsonSchema)}`;

function describeFull(name: string, tool: Tool): string {
  return `## ${name}\n${tool.spec.description}\n${schemaOf(tool)}`;
}

/**
 * Tools ranked by how well they match `query`, with BM25 over their names and descriptions. A name counts three times,
 * since it's the best summary of what a tool does. Tools matching no word are left out.
 */
function rank<T extends {name: string; tool: Tool}>(
  query: string,
  tools: readonly T[],
): T[] {
  return rankBM25(query, tools, t => [
    {text: t.name, weight: 3},
    {text: t.tool.spec.description},
  ]);
}

function describeBrief(name: string, tool: Tool): string {
  const text = tool.spec.description.replace(/\s+/g, ' ').trim();
  const first = /^(.+?[.!?])(\s|$)/.exec(text)?.[1] ?? text;
  const short =
    first.length > BRIEF_CHARS
      ? `${first.slice(0, BRIEF_CHARS).trimEnd()}…`
      : first;

  return `- ${name}${short ? `: ${short}` : ''}`;
}

const isDefined = <T>(v: T | undefined): v is T => v !== undefined;
