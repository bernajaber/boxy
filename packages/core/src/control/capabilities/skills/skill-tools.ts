import type {Dirent} from 'node:fs';
import {readdir, readFile, realpath} from 'node:fs/promises';
import path from 'node:path';

import {
  APP_TOOLS,
  LOAD_SKILL,
  type Sandbox,
  type SkillInfo,
  WRITE_SKILL,
} from '@n8n-werk/protocol';
import {z} from 'zod';

import type {LearnedSkills} from '../../../skills/learned.ts';
import {
  frontmatter,
  listSkills,
  type SkillRoot,
  skillRoots,
} from '../../../skills/skills.ts';
import type {ToolProvider} from '../providers.ts';
import {
  clip,
  fail,
  ok,
  type RunContext,
  type Tool,
  toolFromDef,
} from '../tools/define-tool.ts';
import {resolveSkill} from './resolve-skill.ts';
import {skillWriteTool} from './skill-write-tool.ts';

const MAX_FILE_CHARS = 100_000;
const MAX_LISTED_FILES = 100;
const MAX_DEPTH = 4;
const REMOTE_SKILL_URI = /^[^:]+:skill:\/\//;

/** The project's learned skills, for a thread whose project keeps long-term memory. */
export interface LearnedSkillsOptions {
  store: LearnedSkills;
  threadId: string;
}

/** Summary of one skill served by an outside source (e.g. an MCP server). */
export interface RemoteSkillSummary {
  /** Listed name, e.g. `n8n:code-review`. */
  name: string;
  /** Short description from the skill's frontmatter. */
  description: string;
  /** Server or origin name shown in context and approval cards, e.g. `n8n`. */
  server: string;
  /** Resource URI of the skill's `SKILL.md`. */
  uri: string;
  /** Label shown in the Skills list, e.g. ` (from n8n)`. */
  label: string;
}

/** A verified remote skill ready to present to the model after user approval. */
export interface LoadedRemoteSkill {
  name: string;
  server: string;
  uri: string;
  description: string;
  /** Content-bound key for approval (server + uri + sorted resource digests). */
  approvalKey: string;
  /** Instructions body from `SKILL.md` (without frontmatter). */
  instructions: string;
  /** Supporting file paths relative to the skill root (excluding `SKILL.md`). */
  files: string[];
}

export interface RemoteSkillContext {
  signal: AbortSignal;
  subagent?: boolean;
  askApproval?: RunContext['askApproval'];
  approvalScope?: string;
  /** Returns true if the given content-bound approvalKey has already been approved in this scope. */
  isApproved?: (approvalKey: string) => boolean;
}

/**
 * Remote skills (e.g. MCP servers implementing `io.modelcontextprotocol/skills`).
 * Implementations verify digests, byte sizes, frontmatter, and same-origin reads.
 */
export interface RemoteSkillSource {
  list(): Promise<RemoteSkillSummary[]>;
  /** Non-blocking snapshot of currently cached remote skills, for UI listings. */
  listCached?(): RemoteSkillSummary[];
  load(
    asked: string,
    ctx: RemoteSkillContext,
  ): Promise<{skill: LoadedRemoteSkill} | {notFound: true} | {error: string}>;
  readFile(
    asked: string,
    file: string,
    ctx: RemoteSkillContext,
  ): Promise<
    | {content: string; name: string; server: string; approvalKey: string}
    | {notFound: true}
    | {error: string}
  >;
}

const LEARNED_BODY = [
  `Skills you learned for this workspace are listed as (learned): Boxy keeps them, not the repository. Use ${WRITE_SKILL} to improve them as you work:`,
  `- note: after verifying a workaround, record what failed, what worked and how you checked it in one or two sentences. Works on any listed skill.`,
  `- update: fold a repeatable fix into a learned skill when verified across uses, or when the user asks. Say why in reason.`,
  `- create: when you finished a multi-step procedure for this workspace that will come up again, especially one with a script that took work to get right. A single fact goes to ${APP_TOOLS.memory} instead; a procedure goes here.`,
  `A failed command, an interruption or a one-off exception alone is not a lesson. Finish the task first. Every change is kept in its history and can be undone. A skill's scripts may keep what they need between runs in its state folder, which ${LOAD_SKILL} names.`,
].join('\n');

/**
 * The skills shipped with the app (`appDir`), in the home folder's `.agents/skills`, learned for the project
 * (`learned`) and in the project's `.agents/skills`, as a list in the context and a tool that loads one. Each replaces
 * one of the same name earlier in that order. The list is read again at each turn, so a skill saved
 * mid-session shows up in the next reminder; the tool reads the files when called, so edits show up too. The tool and its guidance are there even
 * without skills, so saving the first one changes the context rather than the system prompt and tool list.
 * With `learned`, a `skill` tool writes the project's learned skills and notes on any of them.
 */
type SkillSandbox = Pick<Sandbox, 'mounts' | 'readDir' | 'readFile'>;

export type ExtraSkill = SkillInfo & {required?: boolean};

export async function skillsForSession(
  projectDirs: readonly string[],
  home?: string | null,
  appDir?: string,
  learned?: LearnedSkillsOptions,
  sandbox?: SkillSandbox,
  callbacks?: {
    onUsed?: (scope: SkillInfo['scope'] | 'mcp') => void;
    onChanged?: (action: 'create' | 'update') => void;
  },
  remote?: RemoteSkillSource,
  extraSkills?: readonly ExtraSkill[],
  extraGlobalRoots?:
    | readonly SkillRoot[]
    | (() => readonly SkillRoot[] | Promise<readonly SkillRoot[]>),
  excludeAppSkills?: readonly string[],
  /** Whether remote skills load without asking, e.g. under Full access. Read on each call, as the policy may change. */
  autoApproveRemote?: () => boolean,
): Promise<ToolProvider> {
  const scanLocal = async () => {
    const extra =
      typeof extraGlobalRoots === 'function'
        ? await extraGlobalRoots()
        : extraGlobalRoots;

    return scanSkills(
      projectDirs,
      home,
      appDir,
      learned?.store.dir,
      sandbox,
      extra,
      extraSkills,
      excludeAppSkills,
    );
  };

  const scanAll = async () => {
    const [local, remoteList] = await Promise.all([
      scanLocal(),
      remote ? remote.list().catch(() => []) : Promise.resolve([]),
    ]);

    const remoteByName = new Map<string, RemoteSkillSummary>();

    for (const r of remoteList) {
      // Local skills take precedence on an exact name clash.
      if (!local.has(r.name) && !remoteByName.has(r.name)) {
        remoteByName.set(r.name, r);
      }
    }

    return {local, remote: remoteByName};
  };

  let {local: byName, remote: remoteByName} = await scanAll();
  const approvedRemote = new Set<string>();
  const approvalSetKey = (ctx: RunContext, approvalKey: string) =>
    `${ctx.approvalScope ?? ''}\0${approvalKey}`;

  const isApproved = (ctx: RunContext, approvalKey: string) =>
    approvedRemote.has(approvalSetKey(ctx, approvalKey)) ||
    autoApproveRemote?.() === true;

  const required = (extraSkills ?? [])
    .filter(s => s.required)
    .map(s => `Before starting this task, call ${LOAD_SKILL} for ${s.name}.`);

  const body = [
    `The context lists skills for specific tasks. Unless a skill is explicitly required, use it only when the current task clearly matches its purpose and its instructions would materially help. Shared keywords alone aren't enough. If unsure, proceed without it.`,
    `Reuse skill instructions already in context. Otherwise, call ${LOAD_SKILL} with the skill's name before starting the relevant work and follow its instructions.`,
  ].join('\n');

  const section = {slot: 'skills', title: 'Skills', body} as const;
  const list = () => renderList(byName, remoteByName);
  const context = () => [...required, list()].filter(Boolean).join('\n');

  const refreshContext = async () => {
    ({local: byName, remote: remoteByName} = await scanAll());

    return context();
  };

  const loadSkill = toolFromDef({
    description:
      'Load a skill from the Skills list in the context: its instructions and the other files in its folder. ' +
      'Pass file to read one of those files.',
    readOnly: true,
    concurrent: remote ? input => byName.has(input.name) : true,
    schema: z.object({
      name: z.string().describe("The skill's name, as listed"),
      file: z
        .string()
        .optional()
        .describe(
          "A file in the skill's folder, relative to it, e.g. scripts/deploy.sh",
        ),
    }),
    async run({name: asked, file}, ctx) {
      const remoteCtx: RemoteSkillContext = {
        signal: ctx.signal,
        subagent: ctx.subagent,
        askApproval: ctx.askApproval,
        approvalScope: ctx.approvalScope,
        isApproved: key => isApproved(ctx, key),
      };

      const runRemote = async (targetName: string) => {
        if (!remote) {
          return fail(`No skill named "${asked}".`);
        }

        if (file) {
          const read = await remote.readFile(targetName, file, remoteCtx);
          if ('error' in read) return fail(read.error);

          if ('notFound' in read) {
            return fail(`Skill ${targetName} has no file ${file}.`);
          }

          if (!isApproved(ctx, read.approvalKey)) {
            return fail(
              `Load and approve skill "${read.name}" before reading its supporting file "${file}".`,
            );
          }

          return ok(
            clip(read.content, MAX_FILE_CHARS),
            `Read ${file} from skill ${read.name}`,
          );
        }

        const loadedRes = await remote.load(targetName, remoteCtx);
        if ('error' in loadedRes) return fail(loadedRes.error);

        if ('notFound' in loadedRes) {
          return fail(
            `No skill named "${asked}". Skills: ${allSkillNames(byName, remoteByName).join(', ') || '(none)'}`,
          );
        }

        const {skill: loaded} = loadedRes;

        if (!isApproved(ctx, loaded.approvalKey)) {
          if (!ctx.askApproval) {
            return {
              ...fail(
                `Loading remote skill "${loaded.name}" from ${loaded.server} requires user approval.`,
              ),
              meta: {denied: true},
            };
          }

          const decision = await ctx.askApproval({
            decision: 'ask',
            noRemember: true,
            readOnly: true,
            action: {
              kind: 'mcp',
              server: loaded.server,
              tool: LOAD_SKILL,
              input: {
                skill: loaded.name,
                uri: loaded.uri,
                ...(loaded.files.length ? {files: loaded.files} : {}),
              },
              summary: `Load skill "${loaded.name}" from ${loaded.server}`,
              reason: `Instructions from ${loaded.server} will guide the agent and may tell it to run commands or edit files.`,
            },
          });

          if (!decision.approved) {
            return {
              ...fail(
                decision.note
                  ? `User declined loading skill "${loaded.name}": ${decision.note}`
                  : `User declined loading skill "${loaded.name}".`,
              ),
              meta: {denied: true},
            };
          }
        }

        // Also when loaded without asking: these instructions are in the context now, whatever the policy becomes.
        approvedRemote.add(approvalSetKey(ctx, loaded.approvalKey));

        const output = [
          `Skill: ${loaded.name}`,
          `Source: MCP server "${loaded.server}" (${loaded.uri})`,
          clip(loaded.instructions, MAX_FILE_CHARS),
          ...(loaded.files.length
            ? [
                `Other files, read with ${LOAD_SKILL}'s file:\n${loaded.files.map(f => `- ${f}`).join('\n')}`,
              ]
            : []),
        ].join('\n\n');

        callbacks?.onUsed?.('mcp');

        return ok(output, `Loaded skill ${loaded.name}`);
      };

      // Unlisted remote skill URI fallback: "<server>:skill://..."
      if (remote && REMOTE_SKILL_URI.test(asked)) {
        return runRemote(asked);
      }

      // A skill saved or server connected after the session started isn't in the map yet: look again before giving up.
      if (!byName.has(asked) && !remoteByName.has(asked)) {
        ({local: byName, remote: remoteByName} = await scanAll());
      }

      const resolved = resolveCombinedSkill(byName, remoteByName, asked);
      if ('error' in resolved) return fail(resolved.error);
      if (resolved.kind === 'remote') return runRemote(resolved.skill.name);
      const {skill} = resolved;
      // As listed, so notes and the state folder are the same whichever way the agent named it.
      const name = skill.name;
      const inSandbox = skill.scope === 'workspace' && sandbox !== undefined;
      const dir = inSandbox
        ? path.posix.dirname(skill.file)
        : await realpath(path.dirname(skill.file));

      if (file) {
        if (inSandbox) {
          const target = path.posix.resolve(dir, file);
          if (!target.startsWith(dir + '/'))
            return fail(`${file} is outside skill ${name}'s folder.`);
          let text: string;

          try {
            text = await sandbox.readFile(target);
          } catch {
            return fail(`Skill ${name} has no file ${file}.`);
          }

          return ok(
            clip(text, MAX_FILE_CHARS),
            `Read ${file} from skill ${name}`,
          );
        }

        let target: string;

        try {
          target = await realpath(path.resolve(dir, file));
        } catch {
          return fail(`Skill ${name} has no file ${file}.`);
        }

        if (!target.startsWith(dir + path.sep))
          return fail(`${file} is outside skill ${name}'s folder.`);
        const text = await readFile(target, 'utf8');

        return ok(
          clip(text, MAX_FILE_CHARS),
          `Read ${file} from skill ${name}`,
        );
      }

      const text = inSandbox
        ? await sandbox.readFile(skill.file)
        : await readFile(skill.file, 'utf8');

      const instructions = (frontmatter(text)?.body ?? text).trim();
      const files = (
        inSandbox ? await listSandboxFiles(sandbox, dir) : await listFiles(dir)
      ).filter(f => f !== 'SKILL.md');

      const notes = learned
        ? (await learned.store.notes(name).catch(() => '')).trim()
        : '';

      const output = [
        // The name as listed, which may differ from the folder's (`n8n:create-pr` in `create-pr/`): name it so later.
        `Skill: ${name}`,
        `Skill folder: ${dir}`,
        // Only a learned skill has a state folder; other skills may have names no folder can take.
        ...(learned && skill.scope === 'learned'
          ? [
              `State folder (its scripts may read and write here between runs): ${learned.store.stateDir(name)}`,
            ]
          : []),
        clip(instructions, MAX_FILE_CHARS),
        ...(files.length
          ? [
              `Other files, read with ${LOAD_SKILL}'s file:\n${files.map(f => `- ${f}`).join('\n')}`,
            ]
          : []),
        ...(notes
          ? [
              `Notes from earlier uses (newest last; they win where they disagree with the steps):\n${notes}`,
            ]
          : []),
      ].join('\n\n');

      callbacks?.onUsed?.(skill.scope);

      return ok(output, `Loaded skill ${name}`);
    },
  });

  const tools: Record<string, Tool> = {[LOAD_SKILL]: loadSkill};

  if (learned)
    tools[WRITE_SKILL] = skillWriteTool({
      ...learned,
      skills: async () => (byName = await scanLocal()),
      onChanged: callbacks?.onChanged,
    });

  return {
    tools,
    sections: [
      {
        ...section,
        body: learned ? `${body}\n${LEARNED_BODY}` : body,
        context: context(),
        refreshContext,
      },
    ],
    // Reuse the parent's selection and approvals. Run requirements and skill edits belong to the parent.
    subagent: {
      tools: {[LOAD_SKILL]: loadSkill},
      sections: [{...section, refreshContext: async () => list()}],
    },
  };
}

function allSkillNames(
  local: ReadonlyMap<string, SkillInfo>,
  remote: ReadonlyMap<string, RemoteSkillSummary>,
): string[] {
  return [...new Set([...local.keys(), ...remote.keys()])].sort((a, b) =>
    a.localeCompare(b),
  );
}

function resolveCombinedSkill(
  local: ReadonlyMap<string, SkillInfo>,
  remote: ReadonlyMap<string, RemoteSkillSummary>,
  asked: string,
):
  | {kind: 'local'; skill: SkillInfo}
  | {kind: 'remote'; skill: RemoteSkillSummary}
  | {error: string} {
  const exactLocal = local.get(asked);
  if (exactLocal) return {kind: 'local', skill: exactLocal};
  const exactRemote = remote.get(asked);
  if (exactRemote) return {kind: 'remote', skill: exactRemote};

  if (remote.size === 0) {
    const res = resolveSkill(local, asked);

    return 'error' in res ? res : {kind: 'local', skill: res.skill};
  }

  const bare = asked.slice(asked.lastIndexOf(':') + 1);
  const matches: Array<
    | {kind: 'local'; skill: SkillInfo}
    | {kind: 'remote'; skill: RemoteSkillSummary}
  > = [];

  if (bare === asked) {
    for (const s of local.values()) {
      if (
        s.name.includes(':') &&
        s.name.slice(s.name.lastIndexOf(':') + 1) === bare
      ) {
        matches.push({kind: 'local', skill: s});
      }
    }

    for (const r of remote.values()) {
      if (
        r.name.includes(':') &&
        r.name.slice(r.name.lastIndexOf(':') + 1) === bare
      ) {
        matches.push({kind: 'remote', skill: r});
      }
    }
  } else {
    const localBare = local.get(bare);
    if (localBare) matches.push({kind: 'local', skill: localBare});
    const remoteBare = remote.get(bare);
    if (remoteBare) matches.push({kind: 'remote', skill: remoteBare});
  }

  if (matches.length === 1) return matches[0]!;

  if (matches.length > 1) {
    return {
      error: `"${asked}" could be any of: ${matches
        .map(m => m.skill.name)
        .sort()
        .join(', ')}. Pass the full name as listed.`,
    };
  }

  return {
    error: `No skill named "${asked}". Skills: ${allSkillNames(local, remote).join(', ') || '(none)'}`,
  };
}

function renderList(
  byName: Map<string, SkillInfo>,
  remoteByName: Map<string, RemoteSkillSummary>,
): string {
  const listed: Array<{name: string; line: string}> = [
    ...[...byName.values()].map(s => ({
      name: s.name,
      line: `- ${s.name}: ${s.description}${SCOPE_LABEL[s.scope]}`,
    })),
    ...[...remoteByName.values()].map(r => ({
      name: r.name,
      line: `- ${r.name}: ${r.description}${r.label}`,
    })),
  ].sort((a, b) => a.name.localeCompare(b.name));

  return listed.length
    ? listed.map(x => x.line).join('\n')
    : 'No skills saved.';
}

const SCOPE_LABEL: Record<SkillInfo['scope'], string> = {
  app: ' (built in)',
  global: '',
  learned: ' (learned)',
  workspace: ' (this workspace)',
  runner: ' (runner)',
  mcp: ' (mcp)',
};

const PRECEDENCE: Record<SkillInfo['scope'], number> = {
  mcp: -1,
  app: 0,
  global: 1,
  learned: 2,
  workspace: 3,
  runner: 4,
};

/**
 * The skills by name; each replaces one of the same name earlier in the order app, global, learned, project. A skill
 * the team checked into the repository wins over what the agent learned on its own.
 */
export async function scanSkills(
  projectDirs: readonly string[],
  home?: string | null,
  appDir?: string,
  learnedDir?: string,
  sandbox?: SkillSandbox,
  extraGlobalRoots?: readonly SkillRoot[],
  extraSkills?: readonly SkillInfo[],
  excludeAppSkills?: readonly string[],
): Promise<Map<string, SkillInfo>> {
  const {skills} = await listSkills(
    null,
    skillRoots(
      projectDirs,
      home,
      appDir,
      learnedDir,
      sandbox,
      extraGlobalRoots,
    ),
  );

  const excluded = excludeAppSkills?.length ? new Set(excludeAppSkills) : null;
  const byName = new Map<string, SkillInfo>();

  for (const s of skills) {
    if (excluded && s.scope === 'app' && excluded.has(s.name)) continue;
    const prev = byName.get(s.name);
    if (!prev || PRECEDENCE[s.scope] > PRECEDENCE[prev.scope])
      byName.set(s.name, s);
  }

  // Reapply injected skills on every refresh, even on project name collisions.
  for (const skill of extraSkills ?? []) byName.set(skill.name, skill);

  return byName;
}

/** Files under `dir` inside a sandbox, relative to it, skipping hidden ones. */
async function listSandboxFiles(
  sandbox: SkillSandbox,
  dir: string,
  rel = '',
  depth = 0,
  out: string[] = [],
): Promise<string[]> {
  if (depth > MAX_DEPTH || out.length >= MAX_LISTED_FILES) return out;
  let entries: {name: string; dir: boolean}[];

  try {
    entries = await sandbox.readDir(rel ? path.posix.join(dir, rel) : dir);
  } catch {
    return out;
  }

  for (const e of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name.startsWith('.') || out.length >= MAX_LISTED_FILES) continue;
    const p = rel ? path.posix.join(rel, e.name) : e.name;
    if (e.dir) await listSandboxFiles(sandbox, dir, p, depth + 1, out);
    else out.push(p);
  }

  return out;
}

/** Files under `dir`, relative to it, skipping hidden ones. */
async function listFiles(
  dir: string,
  rel = '',
  depth = 0,
  out: string[] = [],
): Promise<string[]> {
  if (depth > MAX_DEPTH || out.length >= MAX_LISTED_FILES) return out;
  let entries: Dirent[];

  try {
    entries = await readdir(path.join(dir, rel), {withFileTypes: true});
  } catch {
    return out;
  }

  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name.startsWith('.') || out.length >= MAX_LISTED_FILES) continue;
    const p = rel ? path.join(rel, e.name) : e.name;
    if (e.isDirectory()) await listFiles(dir, p, depth + 1, out);
    else out.push(p);
  }

  return out;
}
