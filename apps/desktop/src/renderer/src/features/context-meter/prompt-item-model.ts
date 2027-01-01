import type {Item as TranscriptItem} from '../transcript/transcript-reducer';

export type ToolTranscriptItem = Extract<TranscriptItem, {kind: 'tool'}>;

type PromptItemKind =
  | 'system'
  | 'tool-def'
  | 'memory'
  | 'user'
  | 'assistant-reply'
  | 'tool-step'
  | 'tool-result-orphan';

export interface PromptItemData {
  kind: PromptItemKind;
  label: string;
  subject: string;
  monoSubject?: boolean;
  /** Synthesized or real transcript tool item for ScriptResult / ScriptSummary. */
  toolItem?: ToolTranscriptItem;
  /** Raw wire text/JSON for Copy & Raw inspection. */
  raw: string;
  /** Assistant prose sent alongside tool calls, if any. */
  assistantText?: string;
  /** Optional tool definition fields. */
  toolDef?: {
    name: string;
    description?: string;
    parameters?: unknown;
  };
}

const TOOL_LABELS: Record<string, string> = {
  read_file: 'Read',
  list_files: 'List',
  run_command: 'Run',
  run_script: 'Step',
  search: 'Search',
  grep: 'Search',
  write_file: 'Write',
  edit_file: 'Edit',
  multi_edit: 'Edit',
  show_page: 'Page',
  show_view: 'View',
  show_code_guide: 'Guide',
  spawn_agent: 'Agent',
  load_skill: 'Skill',
  ask_user: 'Ask',
  memory: 'Memory',
  browser_open: 'Open',
  browser_read: 'Read page',
  browser_run: 'Browser',
  browser_screenshot: 'Screenshot',
  find_tools: 'Tools',
  call_tool: 'Call',
  scratchpad: 'Pad',
};

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function friendlyToolLabel(tool: string): string {
  return TOOL_LABELS[tool] ?? capitalize(tool.replace(/_/g, ' '));
}

export function toolCallSubjectText(toolName: string, input: unknown): string {
  if (input && typeof input === 'object') {
    const rec = input as Record<string, unknown>;

    if (
      (toolName === 'run_script' ||
        toolName === 'browser_run' ||
        toolName === 'show_view' ||
        toolName === 'show_page') &&
      typeof rec.title === 'string' &&
      rec.title.trim()
    ) {
      return rec.title.trim();
    }

    if (toolName === 'call_tool' && typeof rec.tool === 'string') {
      const ns = typeof rec.namespace === 'string' ? rec.namespace + ' · ' : '';

      return ns + rec.tool;
    }

    if (typeof rec.command === 'string') return rec.command.split('\n')[0]!;
    if (typeof rec.path === 'string') return rec.path;
    if (typeof rec.pattern === 'string') return rec.pattern;
    if (typeof rec.query === 'string') return rec.query;
  }

  return toolName;
}

export function stripMarkdownInline(s: string): string {
  return s
    .replace(/^#{1,6}\s+/, '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .trim();
}

export function unwrapToolOutput(output: unknown): string {
  let val = output;

  if (
    val &&
    typeof val === 'object' &&
    !Array.isArray(val) &&
    'type' in val &&
    'value' in val
  ) {
    const rec = val as {type: unknown; value: unknown};
    if (rec.type === 'text' || rec.type === 'json') val = rec.value;
  }

  if (typeof val === 'string') return val;

  return JSON.stringify(val, null, 2) ?? '';
}
