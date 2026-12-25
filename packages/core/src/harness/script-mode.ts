import type {ToolProvider} from '../control/capabilities/providers.ts';
import {runScriptTool} from '../control/capabilities/tools/run-script.ts';
import type {ToolNamespace} from '../control/capabilities/tools/tool-catalog.ts';
import {ScriptProcess} from '../execution/script-process.ts';

const SCRIPT_MODE_BODY = [
  'Use `run_script` (always with a short `title`) for file operations, image viewing (`fs.readImage`), shell commands, and multi-step MCP tasks. Use `Promise.all` for independent reads.',
  'For MCP lists, filters, counts, and calculations, fetch the data inside `run_script` with `await call(namespace, tool, args)`, even for one page. Use `call_tool` for a small direct lookup.',
  'Keep raw results in `state`. Inspect the actual fields before calculating. A missing field is not an empty list. Follow cursors only for the requested records. Reuse pages you already fetched. Return only the requested answer or relevant excerpts.',
  'For compacted or past thread history, use `history` inside `run_script` (chain search + read in one script, and return the relevant excerpts rather than guessing regexes over unseen prose; use JS filtering when the format is known, e.g. JSON/JSONL): `history.search(pattern, {threadId?, role?, tool?, newestFirst?, limit?})` -> `Array<{turn, step, role, tool?, toolCallId?, line}>` (newest-first), `history.list({turn?, threadId?, offset?, limit?, tail?})` -> `{totalTurns, turns}` or `{turn, totalSteps, steps}`, `history.read({toolCallId, threadId?})` -> `{turn, step, toolCallId, tool, input, output}` (`input` is the args object, `output` is the raw unclipped string), `history.read({turn, steps?, threadId?, includeToolResults?})` -> string.',
].join('\n');

/**
 * Script mode: `run_script` in place of the built-in file and command tools, with its guidance. `namespaces` are the
 * services its scripts can call, `liveNamespaces` the ones connected since the session started.
 */
export function scriptModeProvider(
  opts: {
    namespaces?: readonly ToolNamespace[];
    liveNamespaces?: () => readonly ToolNamespace[];
  } = {},
): ToolProvider {
  const scripts = new ScriptProcess();

  return {
    omitBuiltins: true,
    dispose: () => scripts.dispose(),
    tools: {
      run_script: runScriptTool({
        scripts,
        namespaces: [...(opts.namespaces ?? [])],
        ...(opts.liveNamespaces && {liveNamespaces: opts.liveNamespaces}),
      }),
    },
    sections: [{slot: 'mcp', title: 'Script mode', body: SCRIPT_MODE_BODY}],
  };
}
