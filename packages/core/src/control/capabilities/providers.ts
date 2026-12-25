import type {NoteSource} from '../../intelligence/context/notes.ts';
import type {PromptSection} from '../../intelligence/context/system-prompt.ts';
import type {Tools} from './tools/registry.ts';
import {catalogTools, type ToolNamespace} from './tools/tool-catalog.ts';

/**
 * A source of tools for a session: built-ins, subagents, skills, an MCP server set, the host's own tools. The engine
 * doesn't care where a tool came from; each provider brings its tools, what the model should know about them, and
 * whatever resource they run on (a sandbox, a connection pool, the host), which stays the provider's business.
 */
export interface ToolProvider {
  /** Offered to the model with every request. */
  tools: Tools;
  /** When true, omit the core built-in file/command tools (e.g. script mode replaces them with `run_script`). */
  omitBuiltins?: boolean;
  /** Loaded only when the model looks them up in the tool catalog. */
  deferred?: ToolNamespace[];
  /**
   * Live lookup for deferred namespaces that connect or reconnect mid-turn (e.g. after signing in to an MCP server),
   * so `find_tools` and `call_tool` can reach them right away without changing the turn's prompt or tool list.
   */
  liveDeferred?: () => readonly ToolNamespace[];
  /** What the model should know about these tools: guidance for the system prompt, facts for the context. */
  sections?: PromptSection[];
  /**
   * Things to tell the model once, as they come up: asked at each turn's start with the user's message, and between
   * steps with the calls just made (see `NoteSource`).
   */
  notes?: NoteSource[];
  /**
   * Tells the session when the provider's tools changed (a server connected, a skill was added). The session applies
   * the change when its next turn starts, never mid-turn, so a turn's prompt and tool list stay the same throughout.
   * Returns a function that stops the notifications.
   */
  onChange?: (changed: () => void) => () => void;
  /** Frees what the tools hold, once their session is done with them. */
  dispose?: () => void;
}

/** @deprecated Use `ToolProvider`. */
export type ExtraTools = ToolProvider;

export const NO_PROVIDER: ToolProvider = {tools: {}};

/** Two providers offered a tool with the same name; the model could only reach one of them. */
export class ToolNameClash extends Error {
  constructor(readonly names: string[]) {
    super(
      `More than one tool source offers ${names.map(n => `"${n}"`).join(', ')}`,
    );

    this.name = 'ToolNameClash';
  }
}

function clashes(sets: readonly Tools[]): string[] {
  const seen = new Set<string>();
  const dupes = new Set<string>();

  for (const set of sets) {
    for (const name of Object.keys(set)) {
      if (seen.has(name)) dupes.add(name);
      seen.add(name);
    }
  }

  return [...dupes];
}

/** Several providers as one. Throws `ToolNameClash` when two offer the same tool. */
export function mergeProviders(...parts: ToolProvider[]): ToolProvider {
  const dupes = clashes(parts.map(p => p.tools));
  if (dupes.length) throw new ToolNameClash(dupes);
  const sections = parts.flatMap(p => p.sections ?? []);
  const deferred = parts.flatMap(p => p.deferred ?? []);
  const liveDeferreds = parts.flatMap(p =>
    p.liveDeferred ? [p.liveDeferred] : [],
  );

  const notes = parts.flatMap(p => p.notes ?? []);
  const watchers = parts.flatMap(p => (p.onChange ? [p.onChange] : []));
  const disposers = parts.flatMap(p => (p.dispose ? [p.dispose] : []));
  const omitBuiltins = parts.some(p => p.omitBuiltins);

  return {
    tools: Object.assign({}, ...parts.map(p => p.tools)),
    ...(omitBuiltins ? {omitBuiltins: true} : {}),
    ...(deferred.length ? {deferred} : {}),
    ...(liveDeferreds.length
      ? {liveDeferred: () => liveDeferreds.flatMap(fn => fn())}
      : {}),
    ...(sections.length ? {sections} : {}),
    ...(notes.length ? {notes} : {}),
    ...(watchers.length
      ? {
          onChange: (changed: () => void) => {
            const stops = watchers.map(w => w(changed));

            return () => {
              for (const stop of stops) stop();
            };
          },
        }
      : {}),
    ...(disposers.length
      ? {
          dispose: () => {
            for (const dispose of disposers) dispose();
          },
        }
      : {}),
  };
}

/**
 * The tools a session offers with every request: the providers', the catalog's two when the session has a catalog
 * (always, so the list doesn't change with what's deferred), and the built-ins. Throws `ToolNameClash` on a name
 * offered twice rather than letting one silently hide the other.
 */
export function assembleTools(
  provider: ToolProvider,
  builtins: Tools,
  withCatalog: boolean,
): Tools {
  const catalog = withCatalog
    ? catalogTools(provider.deferred ?? [], provider.liveDeferred)
    : {};

  const sets = [provider.tools, catalog, provider.omitBuiltins ? {} : builtins];

  const dupes = clashes(sets);
  if (dupes.length) throw new ToolNameClash(dupes);

  return Object.assign({}, ...sets);
}
