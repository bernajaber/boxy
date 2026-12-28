import {z} from 'zod';

/** The tool the agent loads a skill with, by the name the model sees. */
export const LOAD_SKILL = 'load_skill';

/** The tool the agent creates, updates and notes on its own learned skills with. */
export const WRITE_SKILL = 'skill';

/**
 * Where a skill was found: shipped with the app, in the user's home (for every project), learned by the agent for this
 * project (kept by Boxy, not in the repository), in one of a project's folders, or staged by the runner. A skill of the same name found
 * later in that order replaces it.
 */
export const SkillScope = z.enum([
  'app',
  'global',
  'learned',
  'workspace',
  'runner',
  'mcp',
]);
export type SkillScope = z.infer<typeof SkillScope>;

/** A folder holding a `SKILL.md`, whose frontmatter names the skill and says when to use it. */
export const SkillInfo = z.object({
  name: z.string(),
  description: z.string(),
  /** The start of the instructions after the frontmatter, ending in `…` when cut. */
  preview: z.string(),
  scope: SkillScope,
  /** The skill's `SKILL.md`. */
  file: z.string(),
  /** The skills folder it was found in, for display, e.g. `~/.agents/skills`. */
  location: z.string(),
});
export type SkillInfo = z.infer<typeof SkillInfo>;

/** A skill name without its plugin: `code-review` for `eng:code-review`. */
export function bareSkillName(name: string): string {
  return name.slice(name.lastIndexOf(':') + 1);
}

/** The skills a client shows for one project, or for no project (global settings). */
export const SkillsView = z.object({
  workspaceId: z.string().nullable(),
  skills: z.array(SkillInfo),
  /** `SKILL.md` files that couldn't be read as a skill, with the reason. */
  problems: z.array(z.object({file: z.string(), error: z.string()})),
  /** The folders searched, for display. */
  globalFolders: z.array(z.string()),
  workspaceFolders: z.array(z.string()),
});
export type SkillsView = z.infer<typeof SkillsView>;

/** A project's skills; with `worktreeId`, its folders' skills are read from that worktree's copies. */
export const SkillsQuery = z.object({
  workspaceId: z.string().optional(),
  worktreeId: z.string().optional(),
  threadId: z.string().optional(),
});
export type SkillsQuery = z.infer<typeof SkillsQuery>;

/** Opens a skill's `SKILL.md` in its default app, or shows it in the file manager. Only listed skills qualify. */
export const SkillOpen = z.object({
  workspaceId: z.string().optional(),
  worktreeId: z.string().optional(),
  file: z.string().min(1),
  action: z.enum(['open', 'reveal']),
});
export type SkillOpen = z.infer<typeof SkillOpen>;

/** Kind of configured skill source: a git repository (cloned & synced) or a local folder on disk. */
export const SkillSourceKind = z.enum(['git', 'folder']);
export type SkillSourceKind = z.infer<typeof SkillSourceKind>;

/** Compact summary of one skill inside a skill source, for hover cards and plugin expansion. */
export const SkillSourceSkill = z.object({
  name: z.string(),
  description: z.string(),
  plugin: z.string().optional(),
});
export type SkillSourceSkill = z.infer<typeof SkillSourceSkill>;

/** One plugin discovered inside a marketplace or plugin-structured skill source. */
export const SkillSourcePlugin = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  skills: z.array(SkillSourceSkill),
});
export type SkillSourcePlugin = z.infer<typeof SkillSourcePlugin>;

/** A configured (or built-in) skill source shown in Settings -> Skills. */
export const SkillSourceEntry = z.object({
  id: z.string(),
  kind: SkillSourceKind,
  name: z.string(),
  /** Display subtitle: repo shorthand/URL or tilde-formatted folder path. */
  detail: z.string(),
  /** Underlying clone URL (git) or absolute directory path (folder). */
  target: z.string(),
  enabled: z.boolean(),
  /** Selected plugin IDs when the source exposes plugins. */
  enabledPlugins: z.array(z.string()).optional(),
  /** Discovered plugins, when the repo/folder uses a plugin layout. */
  plugins: z.array(SkillSourcePlugin).optional(),
  /** Active skills currently loaded from this source. */
  skills: z.array(SkillSourceSkill),
  /** ISO timestamp of the last successful git sync. */
  lastSyncedAt: z.string().optional(),
  /** Error from the last sync or scan attempt, if any. */
  error: z.string().optional(),
  /** True when the source was added from auto-detected local setups. */
  detected: z.boolean().optional(),
  /** True for the built-in ~/.agents/skills folder (cannot be removed). */
  builtIn: z.boolean().optional(),
});
export type SkillSourceEntry = z.infer<typeof SkillSourceEntry>;

/** A local skills folder detected from another agent (Claude Code, Codex, Cursor, opencode) not yet added. */
export const DetectedSkillSource = z.object({
  id: z.string(),
  name: z.string(),
  detail: z.string(),
  path: z.string(),
  skills: z.array(SkillSourceSkill),
});
export type DetectedSkillSource = z.infer<typeof DetectedSkillSource>;

/** Full view for Settings -> Skills sources & auto-detected setups. */
export const SkillSourcesView = z.object({
  sources: z.array(SkillSourceEntry),
  detected: z.array(DetectedSkillSource),
});
export type SkillSourcesView = z.infer<typeof SkillSourcesView>;

export const InspectSkillRepoInput = z.object({
  url: z.string().min(1),
});
export type InspectSkillRepoInput = z.infer<typeof InspectSkillRepoInput>;

export const InspectSkillRepoResult = z.object({
  name: z.string(),
  url: z.string(),
  cloneUrl: z.string(),
  plugins: z.array(SkillSourcePlugin),
  skills: z.array(SkillSourceSkill),
});
export type InspectSkillRepoResult = z.infer<typeof InspectSkillRepoResult>;

export const AddSkillSourceInput = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('git'),
    url: z.string().min(1),
    name: z.string().optional(),
    enabledPlugins: z.array(z.string()).optional(),
  }),
  z.object({
    kind: z.literal('folder'),
    path: z.string().min(1),
    name: z.string().optional(),
    detected: z.boolean().optional(),
  }),
]);
export type AddSkillSourceInput = z.infer<typeof AddSkillSourceInput>;

export const UpdateSkillSourceInput = z.object({
  id: z.string().min(1),
  enabled: z.boolean().optional(),
  enabledPlugins: z.array(z.string()).optional(),
});
export type UpdateSkillSourceInput = z.infer<typeof UpdateSkillSourceInput>;
