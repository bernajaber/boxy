import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {arch, platform} from 'node:os';
import {basename} from 'node:path';

import type {CoreEvent} from '@n8n-werk/protocol';
import type {AgentSessionAgent} from '@n8n-werk/protocol/host-api/agent-sessions';
import type {ImportedFrom} from '@n8n-werk/protocol/host-api/thread-bundle';

import type {SettingsStore} from '../stores/settings-store';
import type {
  ThreadData,
  ThreadMeta,
  WorkspaceStore,
} from '../stores/workspace-store';

const MAX_TOOL_OUTPUT_CHARS = 8_000;

export interface AgentSessionImportDeps {
  store: WorkspaceStore;
  settings: SettingsStore;
}

interface ParsedToolStep {
  kind: 'tool';
  id: string;
  name: string;
  input: unknown;
  ok?: boolean;
  output?: string;
}

type ParsedStep = {kind: 'text'; text: string} | ParsedToolStep;

interface ParsedTurn {
  userText: string;
  at?: number;
  steps: ParsedStep[];
  usage: {inputTokens: number; outputTokens: number};
}

interface ParsedClaudeSession {
  sessionId: string;
  title: string;
  cwd: string | null;
  gitBranch: string | null;
  createdAt: number;
  updatedAt: number;
  turns: ParsedTurn[];
}

function isInjectedPrefix(text: string): boolean {
  const lower = text.trimStart().toLowerCase();

  return (
    lower.startsWith('# agents.md instructions') ||
    lower.startsWith('<instructions>') ||
    lower.startsWith('<command-name>') ||
    lower.startsWith('<local-command-caveat>')
  );
}

function cleanTitle(text: string | null | undefined): string | null {
  if (!text) return null;
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (!trimmed || isInjectedPrefix(trimmed)) return null;

  return trimmed.length > 120 ? `${trimmed.slice(0, 119)}…` : trimmed;
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;

  if (typeof value === 'string') {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }

  return undefined;
}

function stringifyToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content;

  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (
          part &&
          typeof part === 'object' &&
          typeof (part as {text?: unknown}).text === 'string'
        )
          return (part as {text: string}).text;

        return '';
      })
      .filter(Boolean)
      .join('\n');
  }

  if (content && typeof content === 'object') return JSON.stringify(content);

  return '';
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;

  return `${text.slice(0, maxChars)}\n… [truncated ${omitted} chars]`;
}

function summarizeToolCall(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return name;
  const record = input as Record<string, unknown>;
  const keys = [
    'file_path',
    'path',
    'command',
    'pattern',
    'query',
    'url',
    'description',
    'prompt',
  ];

  for (const key of keys) {
    const val = record[key];

    if (typeof val === 'string' && val.trim()) {
      const compact = val.trim().replace(/\s+/g, ' ');
      const clipped =
        compact.length > 90 ? `${compact.slice(0, 89)}…` : compact;

      return `${name}: ${clipped}`;
    }
  }

  return name;
}

function extractUserTextParts(content: unknown): string[] {
  if (typeof content === 'string') {
    const trimmed = content.trim();

    return trimmed && !isInjectedPrefix(trimmed) ? [trimmed] : [];
  }

  if (!Array.isArray(content)) return [];
  const texts: string[] = [];

  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const obj = part as {type?: unknown; text?: unknown};

    if (obj.type === 'text' && typeof obj.text === 'string') {
      const trimmed = obj.text.trim();
      if (trimmed && !isInjectedPrefix(trimmed)) texts.push(trimmed);
    }
  }

  return texts;
}

function extractToolResults(
  content: unknown,
): {toolUseId: string; isError: boolean; output: string}[] {
  if (!Array.isArray(content)) return [];
  const results: {toolUseId: string; isError: boolean; output: string}[] = [];

  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const obj = part as {
      type?: unknown;
      tool_use_id?: unknown;
      is_error?: unknown;
      content?: unknown;
    };

    if (obj.type === 'tool_result' && typeof obj.tool_use_id === 'string') {
      results.push({
        toolUseId: obj.tool_use_id,
        isError: obj.is_error === true,
        output: stringifyToolResultContent(obj.content),
      });
    }
  }

  return results;
}

/** Parses a Claude Code `.jsonl` session file into structured turns and metadata. */
function parseClaudeSessionJsonl(
  jsonlText: string,
  fallbackId: string,
): ParsedClaudeSession {
  const lines = jsonlText.split(/\r?\n/);
  const records: Record<string, unknown>[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    try {
      const obj: unknown = JSON.parse(trimmed);
      if (obj && typeof obj === 'object')
        records.push(obj as Record<string, unknown>);
    } catch {
      // Ignore truncated/corrupt lines
    }
  }

  let sessionId = fallbackId;
  let customTitle: string | null = null;
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let createdAt: number | undefined;
  let updatedAt: number | undefined;

  const turns: ParsedTurn[] = [];
  let currentTurn: ParsedTurn | null = null;
  const toolById = new Map<string, ParsedToolStep>();
  const counted = new Set<unknown>();

  for (const rec of records) {
    const ts = parseTimestamp(rec.timestamp);

    if (ts !== undefined) {
      if (createdAt === undefined || ts < createdAt) createdAt = ts;
      if (updatedAt === undefined || ts > updatedAt) updatedAt = ts;
    }

    if (typeof rec.sessionId === 'string' && rec.sessionId)
      sessionId = rec.sessionId;
    if (typeof rec.cwd === 'string' && rec.cwd && !cwd) cwd = rec.cwd;
    if (typeof rec.gitBranch === 'string' && rec.gitBranch && !gitBranch)
      gitBranch = rec.gitBranch;

    if (rec.type === 'custom-title' && typeof rec.customTitle === 'string') {
      const title = cleanTitle(rec.customTitle);
      if (title) customTitle = title;
      continue;
    }

    // Skip sidechain (subagent) records and harness metadata injections.
    if (rec.isSidechain === true || rec.isMeta === true) continue;

    if (rec.type === 'user') {
      const message = rec.message as {content?: unknown} | undefined;
      const content = message?.content;

      for (const tr of extractToolResults(content)) {
        const call = toolById.get(tr.toolUseId);

        if (call) {
          call.ok = !tr.isError;
          call.output = tr.output;
        }
      }

      const userTexts = extractUserTextParts(content);

      if (userTexts.length > 0) {
        currentTurn = {
          userText: userTexts.join('\n\n'),
          at: ts,
          steps: [],
          usage: {inputTokens: 0, outputTokens: 0},
        };

        turns.push(currentTurn);
      }

      continue;
    }

    if (rec.type === 'assistant') {
      if (!currentTurn) {
        currentTurn = {
          userText: '(continued session)',
          at: ts,
          steps: [],
          usage: {inputTokens: 0, outputTokens: 0},
        };

        turns.push(currentTurn);
      }

      const message = rec.message as
        | {
            content?: unknown;
            id?: unknown;
            usage?: {input_tokens?: unknown; output_tokens?: unknown};
          }
        | undefined;

      const usage = message?.usage;

      // A message has a record per content block, each with the usage of all of it.
      if (usage && typeof usage === 'object' && !counted.has(message.id)) {
        if (message.id) counted.add(message.id);
        if (typeof usage.input_tokens === 'number')
          currentTurn.usage.inputTokens += usage.input_tokens;
        if (typeof usage.output_tokens === 'number')
          currentTurn.usage.outputTokens += usage.output_tokens;
      }

      const content = message?.content;

      if (typeof content === 'string') {
        const trimmed = content.trim();
        if (trimmed) currentTurn.steps.push({kind: 'text', text: trimmed});
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (!part || typeof part !== 'object') continue;
          const block = part as {
            type?: unknown;
            text?: unknown;
            id?: unknown;
            name?: unknown;
            input?: unknown;
          };

          if (block.type === 'text' && typeof block.text === 'string') {
            const trimmed = block.text.trim();
            if (trimmed) currentTurn.steps.push({kind: 'text', text: trimmed});
          } else if (
            block.type === 'tool_use' &&
            typeof block.name === 'string'
          ) {
            const callId =
              typeof block.id === 'string' && block.id
                ? block.id
                : randomUUID();

            const step: ParsedToolStep = {
              kind: 'tool',
              id: callId,
              name: block.name,
              input: block.input ?? {},
            };

            currentTurn.steps.push(step);
            toolById.set(callId, step);
          }
        }
      }
    }
  }

  const firstUserTitle =
    turns.length > 0 ? cleanTitle(turns[0]!.userText) : null;

  const title =
    customTitle ?? firstUserTitle ?? '(untitled Claude Code session)';

  const now = Date.now();

  return {
    sessionId,
    title,
    cwd,
    gitBranch,
    createdAt: createdAt ?? now,
    updatedAt: updatedAt ?? now,
    turns,
  };
}

/** Converts a parsed Claude Code session into Loop's `history` and `events` for `threadId`. */
function buildLoopThreadData(
  parsed: ParsedClaudeSession,
  threadId: string,
): ThreadData {
  const events: CoreEvent[] = [];
  const history: {role: 'user' | 'assistant'; content: string}[] = [];
  let seq = 0;

  const pushEvent = (
    ev:
      | Omit<Extract<CoreEvent, {type: 'turn.started'}>, 'sessionId' | 'seq'>
      | Omit<Extract<CoreEvent, {type: 'assistant.delta'}>, 'sessionId' | 'seq'>
      | Omit<Extract<CoreEvent, {type: 'tool.started'}>, 'sessionId' | 'seq'>
      | Omit<Extract<CoreEvent, {type: 'tool.finished'}>, 'sessionId' | 'seq'>
      | Omit<Extract<CoreEvent, {type: 'turn.finished'}>, 'sessionId' | 'seq'>,
  ) => {
    events.push({sessionId: threadId, seq: seq++, ...ev} as CoreEvent);
  };

  const pushHistory = (role: 'user' | 'assistant', content: string) => {
    const text = content.trim();
    if (!text) return;
    const prev = history.at(-1);

    if (prev && prev.role === role) {
      prev.content = `${prev.content}\n\n${text}`;
    } else {
      history.push({role, content: text});
    }
  };

  for (const turn of parsed.turns) {
    pushEvent({
      type: 'turn.started',
      text: turn.userText,
      ...(turn.at !== undefined && {at: turn.at}),
    });

    pushHistory('user', turn.userText);

    const assistantChunks: string[] = [];
    const toolSummaries: string[] = [];

    for (const step of turn.steps) {
      if (step.kind === 'text') {
        pushEvent({type: 'assistant.delta', text: step.text});
        assistantChunks.push(step.text);
      } else {
        const summary = summarizeToolCall(step.name, step.input);
        toolSummaries.push(summary);

        pushEvent({
          type: 'tool.started',
          callId: step.id,
          tool: step.name,
          input: step.input,
        });

        const output =
          step.output !== undefined
            ? truncateText(step.output, MAX_TOOL_OUTPUT_CHARS)
            : undefined;

        pushEvent({
          type: 'tool.finished',
          callId: step.id,
          ok: step.ok ?? true,
          summary:
            step.ok === undefined && step.output === undefined
              ? `${summary} (no result recorded)`
              : summary,
          ...(output !== undefined && {output}),
        });
      }
    }

    // Fold Claude Code's tool calls into a compact text note in `history` so
    // Loop's LLM gets the context without foreign tool_use schemas.
    if (toolSummaries.length > 0) {
      const toolNote = `[Claude Code tools used: ${toolSummaries.join('; ')}]`;
      if (assistantChunks.length > 0) assistantChunks.unshift(toolNote);
      else assistantChunks.push(toolNote);
    }

    if (assistantChunks.length > 0)
      pushHistory('assistant', assistantChunks.join('\n\n'));

    pushEvent({
      type: 'turn.finished',
      status: 'completed',
      usage: {
        inputTokens: turn.usage.inputTokens,
        outputTokens: turn.usage.outputTokens,
      },
    });
  }

  return {history, events};
}

/**
 * Imports a past external coding agent session into `workspaceId`'s Local checkout as a new Loop thread.
 */
export async function importAgentSession(
  deps: AgentSessionImportDeps,
  filePath: string,
  agent: AgentSessionAgent,
  workspaceId: string,
): Promise<ThreadMeta> {
  if (agent !== 'claude')
    throw new Error(`Importing ${agent} sessions is not supported yet.`);

  const {store, settings} = deps;
  if (!store.workspace(workspaceId)) throw new Error('Project not found.');

  const model = settings.modelFor(null);
  if (!model) throw new Error('No models are enabled. Add one in Settings.');

  const raw = await readFile(filePath, 'utf8');
  const fallbackId = basename(filePath, '.jsonl') || randomUUID();
  const parsed = parseClaudeSessionJsonl(raw, fallbackId);

  if (parsed.turns.length === 0)
    throw new Error('This session has no conversation turns to import.');

  return store.importThread(workspaceId, dirs => {
    const data = buildLoopThreadData(parsed, dirs.id);
    const imported: ImportedFrom = {
      threadId: parsed.sessionId,
      title: parsed.title,
      app: {
        version: 'claude-code-import',
        os: platform(),
        arch: arch(),
      },
      exportedAt: parsed.updatedAt,
      importedAt: Date.now(),
      turns: parsed.turns.length,
      repos: parsed.cwd
        ? [{folder: parsed.cwd, branch: parsed.gitBranch, commit: null}]
        : [],
      noContext: true,
      source: {
        kind: 'agent-session',
        agent,
        sessionId: parsed.sessionId,
        filePath,
      },
    };

    return {
      title: parsed.title,
      modelId: model.id,
      imported,
      interrupted: false,
      data,
    };
  });
}
