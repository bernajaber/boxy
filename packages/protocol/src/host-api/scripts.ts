import {z} from 'zod';

/** Lifecycle events that can automatically run a project hook. */
export const HOOK_TRIGGERS = [
  'worktree:create',
  'worktree:archive',
  'worktree:land',
  'agent:start',
  'agent:finished',
  'thread:create',
  'thread:archive',
  'git:commit',
] as const;

export type HookTrigger = (typeof HOOK_TRIGGERS)[number];

export const HookTriggerSchema = z.enum(HOOK_TRIGGERS);

/** A named command saved on a project that can be run on demand from the Scripts panel. */
export interface WorkspaceScript {
  id: string;
  name: string;
  command: string;
}

/** A command saved on a project that runs automatically on a lifecycle event. */
export interface WorkspaceHook {
  id: string;
  trigger: HookTrigger;
  command: string;
  enabled: boolean;
}

export type ScriptRunStatus =
  | 'idle'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'stopped';

/** Live or most recent run state of a script or hook in a checkout. */
export interface ScriptRunState {
  id: string;
  kind: 'script' | 'hook';
  status: ScriptRunStatus;
  startedAt?: number;
  finishedAt?: number;
  exitCode?: number | null;
  /** Captured stdout/stderr lines for the output drawer. */
  output: string[];
}

/** A `worktree:create` hook currently running for a worktree in this project. */
export interface ActiveSetupHook {
  worktreeId: string;
  worktreeName?: string;
  hookId: string;
  command: string;
  lastLine?: string;
}

/** Everything the Scripts right-panel tab shows for a checkout. */
export interface ScriptsView {
  scripts: WorkspaceScript[];
  hooks: WorkspaceHook[];
  /** Keyed by script or hook id. */
  runs: Record<string, ScriptRunState>;
  /** Currently running `worktree:create` hooks across this project's worktrees. */
  activeSetupHooks?: ActiveSetupHook[];
}

export const CreateScriptInput = z.strictObject({
  name: z.string().trim().min(1).max(120),
  command: z.string().trim().min(1).max(4000),
});
export type CreateScriptInput = z.infer<typeof CreateScriptInput>;

export const UpdateScriptInput = z.strictObject({
  id: z.string().min(1).max(120),
  name: z.string().trim().min(1).max(120).optional(),
  command: z.string().trim().min(1).max(4000).optional(),
});
export type UpdateScriptInput = z.infer<typeof UpdateScriptInput>;

export const CreateHookInput = z.strictObject({
  trigger: HookTriggerSchema,
  command: z.string().trim().min(1).max(4000),
  enabled: z.boolean().optional(),
});
export type CreateHookInput = z.infer<typeof CreateHookInput>;

export const UpdateHookInput = z.strictObject({
  id: z.string().min(1).max(120),
  trigger: HookTriggerSchema.optional(),
  command: z.string().trim().min(1).max(4000).optional(),
  enabled: z.boolean().optional(),
});
export type UpdateHookInput = z.infer<typeof UpdateHookInput>;

export const RunScriptInput = z.strictObject({
  id: z.string().min(1).max(120),
  kind: z.enum(['script', 'hook']),
});
export type RunScriptInput = z.infer<typeof RunScriptInput>;
