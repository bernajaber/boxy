import path from 'node:path';

import type {ApprovalPolicy} from '@n8n-werk/protocol';
import type {ModelMessage} from 'ai';

import {describeJobs, type Job} from '../../execution/jobs.ts';
import type {WorkspaceView} from '../../execution/sandbox.ts';
import {type CatalogEntry, catalogContext} from './catalog.ts';
import {formatGitStatusSnapshot, scanGitStatus} from './git-status.ts';
import type {PromptSection} from './system-prompt.ts';

const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', '.cursorrules'];
const MAX_INSTRUCTIONS_CHARS = 20_000;
/** Changed files listed per folder in the git status snapshot. */
const MAX_STATUS_LINES = 40;

const TITLES = {
  environment: 'Environment',
  topLevel: 'Top-level entries',
  git: 'Git status',
  catalog: 'Tool catalog',
  instructions: 'Project instructions',
  jobs: 'Background commands',
} as const;

const INSTRUCTIONS_PREAMBLE =
  "These come from the project's own files. Follow them; where they conflict with the system prompt, they win.";

/**
 * One part of what the model is told about where it works. A snapshot is given once, at the start (the workspace's
 * layout, git status); the rest is given again, in a reminder, whenever it changes.
 */
export interface ContextSection {
  title: string;
  body: string;
  snapshot?: boolean;
  /** About this thread alone, not its project or the folder it works in. */
  own?: boolean;
  /** Which slice of the context panel it counts toward. */
  kind?: 'rules' | 'skills' | 'mcp';
}

/** What the model was last told, by section title, kept on the user message that told it. */
export type ContextState = Record<string, string>;

export interface ContextInputs {
  sandbox: WorkspaceView;
  policy: ApprovalPolicy;
  sections?: readonly PromptSection[];
  /** The tool catalog's namespaces; without them (e.g. for subagents) there's no catalog. */
  namespaces?: readonly CatalogEntry[];
  hasRunScript?: boolean;
  /** The thread's commands running in the background; listed so the agent always has their ids. */
  jobs?: readonly Job[];
}

/** The context as it stands. Snapshots are only gathered when asked for, since they take a moment (git). */
export async function buildContext(
  {
    sandbox,
    policy,
    sections = [],
    namespaces,
    hasRunScript,
    jobs = [],
  }: ContextInputs,
  {snapshots}: {snapshots: boolean},
): Promise<ContextSection[]> {
  const mounts = sandbox.mounts;
  const multi = mounts.length > 1;
  const folders = await Promise.all(
    mounts.map(async m => {
      const prefix = multi ? `${m.name}/` : '';
      const [entries, instructions, status] = await Promise.all([
        snapshots ? listTopLevel(sandbox, m.path) : '',
        readInstructions(sandbox, m.path, prefix),
        snapshots ? gitStatus(sandbox, m.path) : undefined,
      ]);

      return {prefix, entries, instructions, status};
    }),
  );

  const first = mounts[0];
  let workspace = '- No workspace mounted.';

  if (first) {
    workspace = multi
      ? [
          '- Workspace folders:',
          ...mounts.map(m => `  - ${m.name}/ (${m.path})`),
          `- Paths start with a folder name, e.g. ${first.name}/README.md. The workspace root itself only holds these folders.`,
          `- Shell commands run in ${first.name}/ unless you pass cwd.`,
        ].join('\n')
      : `- Workspace root: ${first.path}\n- All paths are relative to the workspace root.`;

    workspace += `\n- Platform: ${sandbox.platform.os} (${sandbox.platform.release}), shell commands run via ${sandbox.platform.shell}`;
  }

  const environment = `${workspace}
- Sandbox: ${sandbox.description}
- Approval policy: ${policy}${policy === 'read-only' ? ' (file writes and non-read-only commands will be rejected)' : ''}
- Today's date: ${new Date().toLocaleDateString('en-US', {weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'})}`;

  const out: ContextSection[] = [
    {title: TITLES.environment, body: environment},
  ];

  if (snapshots && folders.length) {
    const topLevel = multi
      ? folders.map(f => `## ${f.prefix}\n${f.entries}`).join('\n\n')
      : folders[0]!.entries;

    out.push({title: TITLES.topLevel, body: topLevel, snapshot: true});
    const repos = folders.filter(f => f.status !== undefined);

    if (repos.length) {
      const body = [
        "As it was when this conversation started; it doesn't update. Run git status for the current state.",
        ...repos.map(f => (multi ? `## ${f.prefix}\n${f.status}` : f.status!)),
      ].join('\n');

      out.push({title: TITLES.git, body, snapshot: true});
    }
  }

  const bodies = await Promise.all(
    sections.map(s => (s.refreshContext ? s.refreshContext() : s.context)),
  );

  sections.forEach((s, i) => {
    const body = bodies[i];
    if (!body) return;
    const kind =
      s.slot === 'skills' ? 'skills' : s.slot === 'mcp' ? 'mcp' : undefined;

    out.push({
      title: s.title,
      body,
      ...(s.own ? {own: true} : {}),
      ...(kind ? {kind} : {}),
    });
  });

  if (namespaces)
    out.push({
      title: TITLES.catalog,
      body: catalogContext(namespaces, hasRunScript),
      kind: 'mcp',
    });
  const instructions = folders
    .map(f => f.instructions)
    .filter(Boolean)
    .join('\n\n')
    .slice(0, MAX_INSTRUCTIONS_CHARS);

  if (instructions) {
    out.push({
      title: TITLES.instructions,
      body: `${INSTRUCTIONS_PREAMBLE}\n${instructions}`,
      kind: 'rules',
    });
  }

  if (jobs.length)
    out.push({
      title: TITLES.jobs,
      body: `${
        hasRunScript
          ? 'Started by you and still running; wait with bg.wait(id), stop with bg.stop(id).'
          : 'Started by you and still running; wait with command_output, stop with command_stop.'
      }\n${describeJobs(jobs)}`,
    });

  return out;
}

const render = (s: {title: string; body: string}) => `# ${s.title}\n${s.body}`;

/**
 * A first message's context, and how much of it a provider can cache for the project's other threads.
 * What every thread of the project is told comes first and is cached. The folder it works in (file list, Git status),
 * what is about the thread alone and the project's instructions follow, the instructions last: with anything between
 * them and the request, low-effort lookups in them went wrong more often, or were answered less plainly.
 * With `cacheRules` the instructions are cached too, ahead of the folder, as subagents have had it.
 * With `ephemeral`, independent checkouts can differ in path, date and staged skills, so only project instructions
 * (first) and the tool catalog are cached.
 */
export function renderWorkspace(
  sections: readonly ContextSection[],
  {
    cacheRules = false,
    ephemeral = false,
  }: {cacheRules?: boolean; ephemeral?: boolean} = {},
): {text: string; prefixChars: number} {
  const cached = (s: ContextSection) => {
    if (ephemeral) return s.kind === 'rules' || s.title === TITLES.catalog;
    if (s.kind === 'rules') return cacheRules;

    return (
      !s.own &&
      !s.snapshot &&
      s.title !== TITLES.environment &&
      s.title !== TITLES.jobs
    );
  };

  const open = '<context>\n';
  const shared = sections.filter(cached);

  // Independent ephemeral checkouts put rules first so matching instructions share a prefix even if tools differ.
  if (ephemeral) {
    shared.sort((a, b) => {
      if (a.kind === 'rules') return -1;
      if (b.kind === 'rules') return 1;

      return 0;
    });
  }

  const first = shared.map(render).join('\n\n');
  const rest = sections
    .filter(s => !cached(s))
    .map(render)
    .join('\n\n');

  return {
    text: `${open}${[first, rest].filter(Boolean).join('\n\n')}\n</context>`,
    prefixChars: first ? open.length + first.length : 0,
  };
}

/** Include all sections and snapshots in their original order. */
export function renderContext(sections: readonly ContextSection[]): string {
  return `<context>\n${sections.map(render).join('\n\n')}\n</context>`;
}

/** The context as last told, from its tracked sections; snapshots, which aren't tracked, are left out. */
export function renderState(state: ContextState): string {
  return renderContext(
    Object.entries(state).map(
      ([title, body]) => ({title, body}) as ContextSection,
    ),
  );
}

/**
 * What changed since `before`, plus any `notes` (e.g. files the user changed), as a block for the next user message,
 * or undefined when there's nothing to say. Snapshots are never given again.
 */
export function renderReminder(
  before: ContextState,
  sections: readonly ContextSection[],
  notes: readonly string[] = [],
): string | undefined {
  const now = stateOf(sections);
  const changed = sections.filter(
    s => !s.snapshot && before[s.title] !== s.body,
  );

  const removed = Object.keys(before).filter(title => !(title in now));
  const parts: string[] = [];

  if (changed.length || removed.length) {
    parts.push(
      'Changed since earlier in this conversation; this replaces what was said before.',
      ...changed.map(s => renderSectionDiff(before[s.title], s)),
      ...removed.map(title => render({title, body: 'No longer applies.'})),
    );
  }

  parts.push(...notes);

  return parts.length ? renderNotes(parts) : undefined;
}

/**
 * Renders a changed section: for bullet-list sections (`- ...`), emits only added/updated/removed items when that is
 * shorter than re-emitting the whole list; otherwise emits the full replacement section.
 */
function renderSectionDiff(
  prevBody: string | undefined,
  section: ContextSection,
): string {
  if (prevBody === undefined) return render(section);
  const prevLines = prevBody.split('\n').filter(Boolean);
  const nextLines = section.body.split('\n').filter(Boolean);

  if (
    prevLines.length === 0 ||
    nextLines.length === 0 ||
    !prevLines.every(l => l.startsWith('- ')) ||
    !nextLines.every(l => l.startsWith('- '))
  ) {
    return render(section);
  }

  const prevSet = new Set(prevLines);
  const nextSet = new Set(nextLines);
  const added = nextLines.filter(l => !prevSet.has(l));
  const removed = prevLines.filter(l => !nextSet.has(l));
  const addedKeys = new Set(added.map(bulletKey).filter(Boolean));
  const removedKeys = new Set(removed.map(bulletKey).filter(Boolean));

  const diffLines = [
    ...added.map(l => {
      const key = bulletKey(l);

      return key && removedKeys.has(key)
        ? `- updated: ${l.slice(2)}`
        : `- added: ${l.slice(2)}`;
    }),
    ...removed
      .filter(l => {
        const key = bulletKey(l);

        return !key || !addedKeys.has(key);
      })
      .map(l => `- removed: ${l.slice(2)}`),
  ];

  if (diffLines.length === 0 || diffLines.length >= nextLines.length) {
    return render(section);
  }

  return `# ${section.title} (changes only)\n${diffLines.join('\n')}`;
}

/** Extracts the leading item name from a `- name: ...` or `- name (...): ...` bullet for matching updates. */
function bulletKey(line: string): string | undefined {
  const rest = line.slice(2);
  const match = /^([^:(]+?)(?:\s*\(|:)/.exec(rest);

  return match?.[1]?.trim() || undefined;
}

/** Notes from n8n Werk, in the block the system prompt says to heed without mentioning. */
export function renderNotes(notes: readonly string[]): string {
  return `<system_reminder>\n${notes.join('\n\n')}\n</system_reminder>`;
}

/** The sections that are tracked for changes, by title. */
export function stateOf(sections: readonly ContextSection[]): ContextState {
  return Object.fromEntries(
    sections.filter(s => !s.snapshot).map(s => [s.title, s.body]),
  );
}

/**
 * Keep the full context in one text part for history. Save its prefix length so
 * request adapters can split it without parsing project files or user text.
 */
export function withContextState(
  message: ModelMessage,
  state: ContextState,
  full = false,
  prefixChars?: number,
  workspaceKey?: string,
): ModelMessage {
  const options = (message.providerOptions ?? {}) as Record<
    string,
    Record<string, unknown>
  >;

  return {
    ...message,
    providerOptions: {
      ...options,
      rokura: {
        ...options.rokura,
        context: state,
        ...(full ? {contextFull: true} : {}),
        ...(prefixChars ? {contextPrefixChars: prefixChars} : {}),
        ...(full && workspaceKey ? {contextWorkspaceKey: workspaceKey} : {}),
      },
    },
  } as ModelMessage;
}

/**
 * The workspace cache key the conversation began under, from the message that told its context. It keeps that one,
 * even when its thread moves to another project, because that is where what it cached is.
 */
export function workspaceKeyOf(
  messages: readonly ModelMessage[],
): string | undefined {
  for (const message of messages) {
    const rokura = (
      message.providerOptions as {rokura?: Record<string, unknown>} | undefined
    )?.rokura;

    const key = rokura?.contextWorkspaceKey;
    if (typeof key === 'string' && key) return key;
    if (rokura?.contextFull) return undefined;
  }

  return undefined;
}

/** Whether `message` told the whole context. Messages saved before the mark existed are told by how they start. */
export function toldFullContext(message: ModelMessage): boolean {
  const rokura = (
    message.providerOptions as {rokura?: Record<string, unknown>} | undefined
  )?.rokura;

  if (rokura?.contextFull === true) return true;
  if (rokura?.context === undefined || typeof message.content === 'string')
    return false;
  const first = message.content[0];

  return first?.type === 'text' && first.text.startsWith('<context>');
}

/** What the model was last told, from the newest message that told it; undefined when it was never told. */
export function announcedContext(
  messages: readonly ModelMessage[],
): ContextState | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== 'user') continue;
    const state = (
      m.providerOptions as {rokura?: {context?: unknown}} | undefined
    )?.rokura?.context;

    if (state && typeof state === 'object') return state as ContextState;
  }

  return undefined;
}

async function listTopLevel(
  sandbox: WorkspaceView,
  root: string,
): Promise<string> {
  const entries = await sandbox.readDir(root);

  return (
    entries
      .filter(e => e.name !== '.git' && e.name !== 'node_modules')
      .map(e => (e.dir ? `${e.name}/` : e.name))
      .sort()
      .slice(0, 100)
      .join('\n') || '(empty)'
  );
}

/**
 * The folder's branch and changed files, or undefined when it isn't in a git repository. Shares an in-flight git
 * status scan with `workspace-watch` on turn 1, collapsing untracked directories in JS to match normal output.
 */
async function gitStatus(
  sandbox: WorkspaceView,
  root: string,
): Promise<string | undefined> {
  const scan = await scanGitStatus(sandbox, root);
  if (!scan) return undefined;

  // The scan lists changed files only, so it doesn't tell that a folder has committed files that are all unchanged.
  const committedDirs = scan.entries.some(
    e => e.code === '??' && e.file.includes('/'),
  )
    ? await sandbox
        .run(
          'git',
          ['ls-tree', '-rd', '--full-tree', '--name-only', '-z', 'HEAD'],
          {cwd: root, timeoutMs: 3_000, maxBuffer: 8 << 20},
        )
        .then(
          r => r.stdout.split('\0'),
          () => [],
        )
    : [];

  return formatGitStatusSnapshot(scan, MAX_STATUS_LINES, committedDirs);
}

async function readInstructions(
  sandbox: WorkspaceView,
  root: string,
  prefix: string,
): Promise<string> {
  const parts: string[] = [];

  for (const name of INSTRUCTION_FILES) {
    try {
      const text = await sandbox.readAbsolute(path.join(root, name));
      parts.push(`## ${prefix}${name}\n${text.trim()}`);
    } catch {}
  }

  return parts.join('\n\n');
}
