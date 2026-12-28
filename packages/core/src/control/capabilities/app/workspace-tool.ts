import {
  APP_TOOLS,
  type AppProposal,
  type HookTrigger,
  HookTriggerSchema,
} from '@n8n-werk/protocol';
import {z} from 'zod';

import type {
  NoteCall,
  NoteSource,
} from '../../../intelligence/context/notes.ts';
import {errorMessage} from '../../../shared/errors.ts';
import {
  EDIT_FILE,
  MULTI_EDIT,
  RUN_COMMAND,
  WRITE_FILE,
} from '../../../shared/tool-names.ts';
import {chainParts} from '../../policy/approval-policy.ts';
import {appActionTool} from '../tools/action-tool.ts';
import {fail, ok} from '../tools/define-tool.ts';

type Proposal = Extract<AppProposal, {domain: 'workspace'}>;

/** What a move or project creation would be, worked out by the host before the user is asked. */
export type WorkspacePlan = Omit<Proposal, 'domain' | 'reason'>;

/** What the agent asks `werk_workspace` to plan. */
export type WorkspacePlanInput =
  | {action: 'move'; to: string}
  | {
      action: 'create';
      name?: string;
      dirs?: string[];
      repos?: Array<{url: string; branch?: string}>;
      move?: boolean;
    }
  | {
      action: 'update';
      workspace?: string;
      name?: string;
      icon?: {
        glyph?: string;
        color?: string;
        background?: boolean;
        image?: string | null;
      } | null;
      add_dirs?: string[];
      remove_dirs?: string[];
      add_repos?: Array<{url: string; branch?: string}>;
      remove_repos?: string[];
      warn_shared_commits?: boolean;
      memory?: boolean;
      worktree_copy?: {mode: 'add' | 'replace'; patterns: string[]} | null;
      default_placement?: 'local' | 'cloud' | null;
      machine_size?: 'small' | 'medium' | 'large' | null;
      cloud_secret_files?: string[];
      scripts?: Array<{id?: string; name: string; command: string}>;
      hooks?: Array<{
        id?: string;
        trigger: HookTrigger;
        command: string;
        enabled?: boolean;
      }>;
    };

/**
 * Where a path the agent worked in belongs, when it isn't where this thread works: another of the user's projects,
 * or another checkout (a worktree, or the main one) of this thread's own project.
 */
export type OtherPlace =
  | {kind: 'workspace'; path: string; name: string; here: string}
  | {
      kind: 'worktree';
      path: string;
      /** The place as the user knows it, e.g. a worktree's name or "your main checkout". */
      name: string;
      /** What werk_worktree's switch takes to go there. */
      to: string;
      here: string;
    };

/** Where the host keeps projects; the tool reads, creates, and moves the thread only through it. */
export interface WorkspaceHost {
  /** The project this thread is in and the user's other projects, as text for the agent. */
  show(): string;
  /** The move or project creation a call would make; throws, saying why, when it can't be made. */
  plan(input: WorkspacePlanInput): WorkspacePlan | Promise<WorkspacePlan>;
  /** Applies the move or project creation the user approved, mid-turn; returns what the agent should know after. */
  apply(proposal: Proposal): Promise<string>;
  /**
   * Where `path` (a workspace path, absolute or starting with ~) belongs, when it's another project or another
   * checkout of this one; undefined when it's where the thread works, or in no project the user has.
   */
  placeOf(path: string): OtherPlace | undefined;
}

const RepoInput = z.object({
  url: z.string().max(2048).describe('An https or ssh git repository URL.'),
  branch: z.string().max(255).optional().describe('Optional branch name.'),
});

const Input = z.object({
  action: z.enum(['show', 'move', 'create', 'update']),
  to: z
    .string()
    .optional()
    .describe('move: the workspace to move this thread to, by name.'),
  workspace: z
    .string()
    .max(200)
    .optional()
    .describe(
      "update: which workspace to edit, by name or id (defaults to this thread's workspace).",
    ),
  name: z
    .string()
    .max(200)
    .optional()
    .describe(
      'create, update: the workspace name (create defaults to the first folder or repository name).',
    ),
  dirs: z
    .array(z.string().max(4096))
    .max(50)
    .optional()
    .describe(
      'create: one or more absolute local folder paths (or ~ paths) for the new workspace. Not allowed in cloud-only mode.',
    ),
  repos: z
    .array(RepoInput)
    .max(50)
    .optional()
    .describe(
      'create: one or more git repository URLs for the new workspace (required in cloud-only mode).',
    ),
  move: z
    .boolean()
    .optional()
    .describe(
      'create: also move this thread into the new workspace once created (default false; the user can choose on the card).',
    ),
  icon: z
    .object({
      glyph: z
        .string()
        .max(64)
        .optional()
        .describe(
          'Icon glyph: any Lucide icon name in kebab-case (e.g. rocket, git-branch, chart-line, flask-conical; see lucide.dev/icons), stack (the default), or a single emoji.',
        ),
      color: z
        .string()
        .max(40)
        .optional()
        .describe(
          'Icon color: red, orange, yellow, lime, green, mint, teal, sky, blue, navy, purple, pink, blush, brown, gray, white.',
        ),
      background: z
        .boolean()
        .optional()
        .describe('Show a tinted background behind the icon (default true).'),
      image: z
        .string()
        .max(200_000)
        .nullable()
        .optional()
        .describe(
          'Custom icon image: a local file path (relative to the workspace, absolute, or ~/...) or a base64 data URL (PNG, JPEG, WebP, GIF, or SVG). Shown instead of the glyph when set. Pass null (or omit while setting glyph/color) to remove a custom image.',
        ),
    })
    .nullable()
    .optional()
    .describe(
      'update: set the workspace icon (glyph/color/background, or a custom image file path / data URL), or null to reset to the default icon.',
    ),
  add_dirs: z
    .array(z.string().max(4096))
    .max(50)
    .optional()
    .describe(
      'update: local folder paths (absolute or ~) to add to the workspace.',
    ),
  remove_dirs: z
    .array(z.string().max(4096))
    .max(50)
    .optional()
    .describe('update: local folder paths to remove from the workspace.'),
  add_repos: z
    .array(RepoInput)
    .max(50)
    .optional()
    .describe('update: git repositories to add to the workspace.'),
  remove_repos: z
    .array(z.string().max(2048))
    .max(50)
    .optional()
    .describe('update: git repository URLs to remove from the workspace.'),
  warn_shared_commits: z
    .boolean()
    .optional()
    .describe(
      'update: warn when committing or pushing files that another thread changed.',
    ),
  memory: z
    .boolean()
    .optional()
    .describe(
      'update: whether long-term memory is enabled for this workspace (true = on, false = off).',
    ),
  worktree_copy: z
    .object({
      mode: z
        .enum(['add', 'replace'])
        .describe(
          'add: add these patterns to the account default; replace: use only these patterns.',
        ),
      patterns: z
        .array(z.string().max(200))
        .max(50)
        .describe('Gitignored file patterns to copy into new worktrees.'),
    })
    .nullable()
    .optional()
    .describe(
      'update: files to copy into new worktrees, or null to use the account default.',
    ),
  default_placement: z
    .enum(['local', 'cloud'])
    .nullable()
    .optional()
    .describe(
      'update: where new threads in this workspace start (local or cloud), or null to follow the account default.',
    ),
  machine_size: z
    .enum(['small', 'medium', 'large'])
    .nullable()
    .optional()
    .describe(
      'update: cloud machine size for this workspace (small, medium, large), or null to follow the account default.',
    ),
  cloud_secret_files: z
    .array(z.string().max(500))
    .max(50)
    .optional()
    .describe(
      'update: secret file paths copied from this computer into Cloud sandboxes (only when Cloud is set up for this workspace).',
    ),
  scripts: z
    .array(
      z.object({
        id: z
          .string()
          .max(120)
          .optional()
          .describe(
            'An existing script id as `show` lists it; omit for a new script.',
          ),
        name: z
          .string()
          .min(1)
          .max(120)
          .describe('Short display name, e.g. "Desktop dev" or "Test".'),
        command: z
          .string()
          .min(1)
          .max(4000)
          .describe(
            'Shell command to run in the workspace checkout, e.g. "pnpm test".',
          ),
      }),
    )
    .max(50)
    .optional()
    .describe(
      'update: the full list of saved scripts, replacing the current list (keep ids of scripts that stay; call `show` first if the workspace may already have scripts).',
    ),
  hooks: z
    .array(
      z.object({
        id: z
          .string()
          .max(120)
          .optional()
          .describe(
            'An existing hook id as `show` lists it; omit for a new hook.',
          ),
        trigger: HookTriggerSchema.describe(
          'Lifecycle event: worktree:create, worktree:archive, worktree:land, agent:start, agent:finished, thread:create, thread:archive, or git:commit.',
        ),
        command: z
          .string()
          .min(1)
          .max(4000)
          .describe('Shell command to run when the trigger fires.'),
        enabled: z
          .boolean()
          .optional()
          .describe('Whether the hook is enabled (default true).'),
      }),
    )
    .max(50)
    .optional()
    .describe(
      'update: the full list of lifecycle hooks, replacing the current list (keep ids of hooks that stay; call `show` first if the workspace may already have hooks).',
    ),
  reason: z
    .string()
    .max(500)
    .optional()
    .describe(
      "move, create, update: one sentence for the user on why, e.g. 'The files you asked me to change are in werk.'",
    ),
});

const DESCRIPTION = `Shows the user's workspaces and their settings, scripts, and hooks, moves this thread to another workspace, registers a new workspace, or updates a workspace's settings, scripts, and hooks in Boxy.
- show: the workspace this thread is in (with its settings, scripts, and hooks), and the user's other workspaces with their folders or repositories. Runs right away.
- move: moves this thread to another workspace's main checkout. Shown to the user as a card; you get the outcome once they answer.
- create: registers a new workspace from one or more local folders (dirs) or git repositories (repos), optionally moving this thread into it. Shown to the user as a card where they can review the name and choose whether to add it or also move this thread there; you get the outcome once they answer.
- update: changes settings, scripts, or hooks of this thread's workspace (or another workspace named in \`workspace\`): name, icon, folders/repos (add_dirs, remove_dirs, add_repos, remove_repos), warn_shared_commits, memory, worktree_copy, default_placement, machine_size, cloud_secret_files, scripts, or hooks. Shown to the user as a card before saving.
After a move (or create with move), the new workspace's folders are the working directory right away; its rules, memory and skills apply from the user's next message. Your access stays as it is: paths into the old workspace work as any folder outside the workspace does.`;

export function workspaceAppTool(host: WorkspaceHost) {
  return appActionTool({
    domain: 'workspace',
    needs: {move: ['to']},
    description: DESCRIPTION,
    schema: Input,
    async propose(input) {
      if (input.action === 'show') return null;

      const plan =
        input.action === 'create'
          ? await host.plan({
              action: 'create',
              ...(input.name !== undefined && {name: input.name}),
              ...(input.dirs !== undefined && {dirs: input.dirs}),
              ...(input.repos !== undefined && {repos: input.repos}),
              ...(input.move !== undefined && {move: input.move}),
            })
          : input.action === 'update'
            ? await host.plan({
                action: 'update',
                ...(input.workspace !== undefined && {
                  workspace: input.workspace,
                }),
                ...(input.name !== undefined && {name: input.name}),
                ...(input.icon !== undefined && {icon: input.icon}),
                ...(input.add_dirs !== undefined && {add_dirs: input.add_dirs}),
                ...(input.remove_dirs !== undefined && {
                  remove_dirs: input.remove_dirs,
                }),
                ...(input.add_repos !== undefined && {
                  add_repos: input.add_repos,
                }),
                ...(input.remove_repos !== undefined && {
                  remove_repos: input.remove_repos,
                }),
                ...(input.warn_shared_commits !== undefined && {
                  warn_shared_commits: input.warn_shared_commits,
                }),
                ...(input.memory !== undefined && {memory: input.memory}),
                ...(input.worktree_copy !== undefined && {
                  worktree_copy: input.worktree_copy,
                }),
                ...(input.default_placement !== undefined && {
                  default_placement: input.default_placement,
                }),
                ...(input.machine_size !== undefined && {
                  machine_size: input.machine_size,
                }),
                ...(input.cloud_secret_files !== undefined && {
                  cloud_secret_files: input.cloud_secret_files,
                }),
                ...(input.scripts !== undefined && {scripts: input.scripts}),
                ...(input.hooks !== undefined && {hooks: input.hooks}),
              })
            : await host.plan({action: 'move', to: input.to!});

      return {
        domain: 'workspace',
        ...plan,
        ...(input.reason && {reason: input.reason}),
      };
    },
    revise(proposed, revised) {
      if (proposed.action !== 'create') return proposed;
      const to = revised.to.trim() || proposed.to;
      const move = proposed.canMove ? Boolean(revised.move) : false;

      return {
        ...proposed,
        to,
        move,
      };
    },
    async run(_input, approved) {
      if (!approved) return ok(host.show(), 'Checked workspaces');

      try {
        const text = await host.apply(approved.proposal);
        const p = approved.proposal;
        const summary =
          p.action === 'update'
            ? `Updated ${p.to}'s settings`
            : p.action === 'create'
              ? p.move
                ? `Added ${p.to} and moved there`
                : `Added workspace ${p.to}`
              : `Moved to ${p.to}`;

        return ok(text, summary);
      } catch (err) {
        return fail(errorMessage(err));
      }
    },
  });
}

/** `cd <dir>` (including Windows `cd /d <dir>` and quoted paths) and `git -C <dir>` in a command. */
const CD = /^cd\s+(?:\/[dD]\s+)?("[^"]+"|'[^']+'|\S+)/;
const GIT_C = /^git\s+-C\s+("[^"]+"|'[^']+'|\S+)/;

const unquote = (s: string) => s.replace(/^(['"])(.*)\1$/, '$2');

/**
 * The paths a step's calls wrote to or ran commands in. Reads are left out: looking at another workspace's code is
 * common and says nothing about where the work belongs. Best effort for commands: `$(…)` and variables get past it.
 */
export function placesWorked(calls: readonly NoteCall[]): string[] {
  const out: string[] = [];

  const addCommandPlaces = (command: string) => {
    for (const part of chainParts(command.slice(0, 2000))) {
      const dir = CD.exec(part)?.[1] ?? GIT_C.exec(part)?.[1];
      // Relative ones are inside wherever the command already is. Match POSIX, ~, Windows drive, and UNC/WSL paths.
      if (dir && /^(['"]?)(\/|~\/|~$|[A-Za-z]:[/\\]|\\\\)/.test(dir))
        out.push(unquote(dir));
    }
  };

  for (const {tool, input, meta} of calls) {
    if (tool === 'run_script') {
      for (const step of meta?.scriptSteps ?? []) {
        if (!step.subject) continue;

        if (
          step.tool === WRITE_FILE ||
          step.tool === EDIT_FILE ||
          step.tool === MULTI_EDIT
        ) {
          out.push(step.subject);
        } else if (step.tool === RUN_COMMAND) {
          addCommandPlaces(step.subject);
        }
      }

      continue;
    }

    const i = (input && typeof input === 'object' ? input : {}) as Record<
      string,
      unknown
    >;

    if (
      (tool === WRITE_FILE || tool === EDIT_FILE || tool === MULTI_EDIT) &&
      typeof i.path === 'string'
    )
      out.push(i.path);

    if (tool !== RUN_COMMAND) continue;
    if (typeof i.cwd === 'string' && i.cwd) out.push(i.cwd);
    if (typeof i.command !== 'string') continue;

    addCommandPlaces(i.command);
  }

  return out;
}

/**
 * Tells the agent, once in a thread, that it worked in another project or another checkout of this one, so it offers
 * the user the move. Once told, never again in the thread: the user decides once, and asks if they change their mind.
 */
export function otherPlaceNotes(
  host: Pick<WorkspaceHost, 'placeOf'>,
): NoteSource {
  return {
    id: 'other-place',
    at: ['step'],
    check({calls, last}) {
      if (last !== undefined || !calls?.length) return undefined;
      let place: OtherPlace | undefined;

      for (const p of placesWorked(calls)) {
        place = host.placeOf(p);
        if (place) break;
      }

      if (!place) return undefined;
      const how =
        place.kind === 'workspace'
          ? `call ${APP_TOOLS.workspace} through call_tool (namespace werk) with action "move" and to "${place.name}"`
          : `call ${APP_TOOLS.worktree} through call_tool (namespace werk) with action "switch" and to "${place.to}"`;

      // Moves often run without a card: worktree ones by default, and all of them with Full access.
      const ask =
        place.kind === 'workspace'
          ? 'In a thread with Full access no card is shown, so ask the user first and make the call only if they agree; otherwise make the call and the user answers on a card.'
          : 'Ask the user first, and make the call only if they agree.';

      return {
        key: place.kind,
        text: `You just worked in ${place.path}, which is in ${place.kind === 'workspace' ? `the user's ${place.name} workspace` : `${place.name} of this workspace`}, but this thread works in ${place.here}. Offer the user to move this thread there, once: ${how}, with a one-sentence reason. ${ask} If they move, carry on there. If they decline, carry on with the task here exactly as before, with the same access, and don't offer again; move later only if the user asks for it.`,
      };
    },
  };
}
