import {z} from 'zod';

import type {BotInput} from './host-api/bots.ts';
import {
  HOOK_TRIGGERS,
  type HookTrigger,
  HookTriggerSchema,
} from './host-api/scripts.ts';
import {
  MAX_WORKSPACE_IMAGE_CHARS,
  WORKSPACE_COLORS,
  WORKSPACE_IMAGE_DATA_URL_RE,
} from './host-api/types.ts';

export {HOOK_TRIGGERS, type HookTrigger, HookTriggerSchema};
import {Schedule} from './host-api/schedule.ts';
import {
  MemoryChange,
  MemoryOrigin,
  MemoryScope,
  normalizeMemoryScope,
} from './long-term-memory.ts';
import {
  followSubject,
  isMcpServerRequest,
  McpCatalogInfo,
  McpProposalRequest,
} from './mcp.ts';
import {describeRule} from './permissions.ts';
import {
  APPROVAL_POLICIES,
  carriesApiKey,
  NETWORK_ACCESS,
  SettingsRequest,
} from './settings.ts';

/** One setting's change in words, for a proposal card: what it was and what it becomes. */
const ProposalChange = z.object({
  label: z.string().max(100),
  /** What it was; left out when it was empty. */
  before: z.string().max(2000).optional(),
  /** What it becomes; one item a line when the setting is a list. */
  after: z.string().max(2000),
});

export type ProposalChange = z.infer<typeof ProposalChange>;

/** Validated patch applied to a workspace when a `project` update proposal is approved. */
const WorkspaceUpdatePatch = z.object({
  name: z.string().max(200).optional(),
  icon: z
    .object({
      glyph: z.string().max(64),
      color: z.enum(WORKSPACE_COLORS),
      image: z
        .string()
        .max(MAX_WORKSPACE_IMAGE_CHARS)
        .regex(WORKSPACE_IMAGE_DATA_URL_RE, 'Not a supported image.')
        .optional(),
      background: z.boolean().optional(),
    })
    .nullable()
    .optional(),
  sources: z
    .array(
      z.discriminatedUnion('kind', [
        z.object({kind: z.literal('folder'), path: z.string().max(4096)}),
        z.object({
          kind: z.literal('repo'),
          url: z.string().max(2048),
          branch: z.string().max(255).optional(),
        }),
      ]),
    )
    .max(100)
    .optional(),
  warnSharedCommits: z.boolean().optional(),
  memoryOff: z.boolean().optional(),
  worktreeCopy: z
    .object({
      mode: z.enum(['add', 'replace']),
      patterns: z.array(z.string().max(200)).max(50),
    })
    .nullable()
    .optional(),
  defaultPlacement: z.enum(['local', 'cloud']).nullable().optional(),
  machineSize: z.enum(['small', 'medium', 'large']).nullable().optional(),
  cloudSecretFiles: z.array(z.string().max(500)).max(50).optional(),
  scripts: z
    .array(
      z.object({
        id: z.string().min(1).max(120).optional(),
        name: z.string().trim().min(1).max(120),
        command: z.string().trim().min(1).max(4000),
      }),
    )
    .max(50)
    .optional(),
  hooks: z
    .array(
      z.object({
        id: z.string().min(1).max(120).optional(),
        trigger: HookTriggerSchema,
        command: z.string().trim().min(1).max(4000),
        enabled: z.boolean(),
      }),
    )
    .max(50)
    .optional(),
});

export type WorkspaceUpdatePatch = z.infer<typeof WorkspaceUpdatePatch>;

/** A place a new thread can run: a project's main checkout or one of its worktrees, on this computer or in its Cloud. */
const ThreadPlace = z.object({
  workspaceId: z.string(),
  workspaceName: z.string().max(200),
  /** Null for the project's main checkout. */
  worktreeId: z.string().nullable(),
  placement: z.enum(['local', 'cloud']),
  /** The place as the user knows it: the default branch (e.g. "main") for the main checkout, else the worktree's name. */
  name: z.string().max(200),
});

/**
 * A change to Boxy's own setup that the agent proposes, one kind per domain. Clients show it as a card,
 * the user may adjust it, and approving it applies it on the host with the same request the client's own UI sends.
 */
function normalizeLegacyThreadPlace(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw;
  const obj = raw as Record<string, unknown>;
  if (!('projectId' in obj) && !('projectName' in obj)) return raw;
  const {projectId, projectName, ...rest} = obj;

  return {
    ...rest,
    workspaceId: obj.workspaceId ?? projectId,
    workspaceName: obj.workspaceName ?? projectName,
  };
}

/** Normalizes legacy pre-rename AppProposal records (domain: 'project', projectId, projectName) to the current shape. */
export function normalizeAppProposal(raw: unknown): AppProposal {
  if (!raw || typeof raw !== 'object') return raw as AppProposal;
  const obj = raw as Record<string, unknown>;

  if (obj.domain === 'project') {
    const {projectId, ...rest} = obj;

    return {
      ...rest,
      domain: 'workspace',
      ...(obj.workspaceId !== undefined || projectId !== undefined
        ? {workspaceId: obj.workspaceId ?? projectId}
        : {}),
    } as AppProposal;
  }

  if (
    obj.domain === 'worktree' &&
    obj.action === 'move_to_project' &&
    'projectId' in obj
  ) {
    const {projectId, ...rest} = obj;

    return {
      ...rest,
      workspaceId: obj.workspaceId ?? projectId,
    } as AppProposal;
  }

  if (obj.domain === 'thread') {
    const hasLegacyId = 'projectId' in obj;
    const rawPlaces = Array.isArray(obj.places) ? obj.places : undefined;
    const hasLegacyPlace =
      rawPlaces?.some(
        p =>
          p &&
          typeof p === 'object' &&
          ('projectId' in p || 'projectName' in p),
      ) ?? false;

    if (hasLegacyId || hasLegacyPlace) {
      const {projectId, ...rest} = obj;

      return {
        ...rest,
        workspaceId: obj.workspaceId ?? projectId,
        ...(rawPlaces
          ? {places: rawPlaces.map(normalizeLegacyThreadPlace)}
          : {}),
      } as AppProposal;
    }
  }

  if (obj.domain === 'memory' && obj.scope && typeof obj.scope === 'object') {
    const scope = obj.scope as Record<string, unknown>;

    if (scope.kind === 'project' || 'projectId' in scope) {
      return {
        ...obj,
        scope: normalizeMemoryScope(
          scope as Parameters<typeof normalizeMemoryScope>[0],
        ),
      } as AppProposal;
    }
  }

  return raw as AppProposal;
}

const AppProposalSchema = z.discriminatedUnion('domain', [
  z.object({
    domain: z.literal('mcp'),
    request: McpProposalRequest,
    /** `${NAME}` values the config needs that the host had no value for; clients ask the user for them and save them as secrets. */
    missingSecrets: z.array(z.string()).optional(),
    /** The catalog entry the config came from, so clients can name the service and say where to get its secrets. */
    catalog: McpCatalogInfo.optional(),
  }),
  z
    .object({
      domain: z.literal('settings'),
      /** A credential request comes without its key: the client asks the user for it and sends the request itself. */
      request: SettingsRequest,
      /** What the request is about by name, e.g. a model or provider, for clients that show it as text. */
      subject: z.string().max(400).optional(),
      /** The credentials there were when a key was asked for, to find the one the user then saved. */
      credentialsBefore: z.array(z.string()).optional(),
    })
    .refine(
      p => !carriesApiKey(p.request),
      'An API key never goes in a proposal; the client sends it to the host.',
    ),
  z.object({
    domain: z.literal('memory'),
    scope: MemoryScope,
    change: MemoryChange,
    origin: MemoryOrigin,
    /** Why it's worth remembering. */
    reason: z.string().max(1000).optional(),
    /** The entry's text now, for changes to one, so the card can show before and after. */
    current: z.string().max(1000).optional(),
  }),
  z.discriminatedUnion('action', [
    z.object({
      domain: z.literal('worktree'),
      action: z.literal('move_to_project'),
      workspaceId: z.string().min(1),
      worktreeId: z.string().min(1),
      worktreeName: z.string().min(1),
      branches: z.array(z.string()),
      fromGroupId: z.string().min(1),
      groupId: z.string().min(1),
      from: z.string().min(1),
      to: z.string().min(1),
      reason: z.string().max(500).optional(),
    }),
    z.object({
      domain: z.literal('worktree'),
      /** Make a new worktree and move the thread into it, or move the thread to an existing place. */
      action: z.enum(['create', 'switch']),
      /** create: the new branch, or the existing one to check out. switch: the branch the target is on. */
      branch: z.string().min(1).max(200),
      /** create: the branch it starts from; null when it opens an existing branch. */
      base: z.string().max(200).nullable(),
      /** create: open `branch` as it exists rather than cutting a new one from `base`. */
      existing: z.boolean().optional(),
      /** switch: the worktree, or null for the main checkout. */
      worktreeId: z.string().nullable().optional(),
      /** create: the workspace project (group) the new worktree goes to, 'default' for none; absent while projects are off. */
      groupId: z.string().min(1).max(200).optional(),
      /** create: that project's name, for the card; absent for none. */
      groupName: z.string().max(200).optional(),
      /** Where the thread works now and where it would go, as the user knows them, e.g. "Local" or a worktree's name. */
      from: z.string().max(200),
      to: z.string().max(200),
      /** Uncommitted files in the checkout being left, workspace-relative; the card asks whether to bring them. */
      changes: z.array(z.string().max(500)).max(200),
      /** The user's answer: bring `changes` along (stash and apply). Only ever true when they ticked it. */
      carry: z.boolean(),
      /** Why the agent wants to move, in its words. */
      reason: z.string().max(500).optional(),
    }),
  ]),
  z.object({
    domain: z.literal('workspace'),
    /** Move this thread to an existing workspace, register a new workspace, or update a workspace's settings. */
    action: z.enum(['move', 'create', 'update']).default('move'),
    /** move, update: the workspace id. */
    workspaceId: z.string().optional(),
    /** The workspace the thread is in now (or being edited) and the target workspace's name. */
    from: z.string().max(200),
    to: z.string().max(200),
    /** The folders the workspace works in. */
    folders: z.array(z.string().max(1000)).max(50),
    /** create: repository URLs when registering a workspace from git repositories instead of local folders. */
    repos: z
      .array(
        z.object({
          url: z.string().max(2048),
          branch: z.string().max(255).nullable().optional(),
        }),
      )
      .max(50)
      .optional(),
    /** create: also move this thread into the new workspace once it's created. */
    move: z.boolean().optional(),
    /** create: whether this thread can be moved into the new workspace (false for cloud threads or repo-only workspaces). */
    canMove: z.boolean().optional(),
    /** update: what changes, in words, one row per setting, for the card. */
    changes: z.array(ProposalChange).max(30).optional(),
    /** update: the validated patch to apply to the workspace on approval. */
    update: WorkspaceUpdatePatch.optional(),
    /** Why the agent offers the move, creation, or settings change, in its words. */
    reason: z.string().max(500).optional(),
  }),
  z.object({
    domain: z.literal('thread'),
    /**
     * Start a new thread, send a message to an existing one, update a thread's settings, or put a schedule (a reminder
     * or a recurring ask) on another thread. Absent in saved proposals from older builds (start).
     */
    action: z.enum(['start', 'message', 'update', 'schedule']).optional(),
    /** The thread's id: for start, chosen when proposed so the card can open it; for message/update, the existing thread. */
    threadId: z.string().min(1).max(100),
    title: z.string().min(1).max(200),
    /** Its first message (start), or the message to send (message); empty for update. */
    prompt: z.string().max(20_000),
    /** Where it will run: one of `places`, which the user may change on the card (start); the target's place (message/update). */
    workspaceId: z.string(),
    worktreeId: z.string().nullable(),
    placement: z.enum(['local', 'cloud']),
    /** Every place it could run, for the card's picker (start); the target's place (message/update). */
    places: z.array(ThreadPlace).max(500),
    /**
     * Make a new worktree in the workspace on this computer and start the thread there, instead of in one of `places`.
     * Only the agent proposes one; the user may keep it or pick an existing place instead, which drops it.
     */
    newWorktree: z
      .object({
        /** The new branch, or the existing one to check out when `existing` is true. */
        branch: z.string().min(1).max(200),
        /** The branch it's cut from; null when it opens an existing branch. */
        base: z.string().min(1).max(200).nullable(),
        /** Open `branch` as it exists (local or remote) rather than cutting a new one from `base`. */
        existing: z.boolean().optional(),
      })
      .optional(),
    /**
     * start: the workspace project (group) of `projectId` it would be in at the proposed place, for the card; absent
     * for none. It holds for that place and the workspace's main checkout: picking another place drops it.
     */
    groupName: z.string().max(200).optional(),
    /**
     * start: the model it runs on, its reasoning effort and context window cap. This thread's unless the user asked for
     * others. Absent in proposals from older builds, which start on this thread's model.
     */
    modelId: z.string().min(1).max(200).optional(),
    /** start: `modelId`'s name as people know it, e.g. "Claude Opus 5.5", for the card. */
    modelName: z.string().max(200).optional(),
    effort: z.string().max(40).optional(),
    contextLimit: z.number().int().positive().optional(),
    /** update: what changes, in words, one row per setting, for the card. */
    changes: z.array(ProposalChange).max(10).optional(),
    /** update: whether to archive (true) or unarchive (false) the thread. */
    archived: z.boolean().optional(),
    /**
     * schedule: when it runs, as the card shows it. A reminder asked for in minutes is fixed to a time when proposed,
     * so it's saved for the time the user approved rather than counted again from when they approved it.
     */
    schedule: Schedule.optional(),
    /** Why the agent wants a new thread, to message one, or to update one, in its words. */
    reason: z.string().max(500).optional(),
    /**
     * A bot's thread for its own use rather than one the user asked for: it stays out of the user's lists until they
     * send it a message.
     */
    private: z.boolean().optional(),
  }),
  z.object({
    domain: z.literal('bot'),
    /** A bot makes another bot, or changes its own settings. */
    action: z.enum(['create', 'update']),
    /** update: the bot that changes. */
    botId: z.string().max(200).optional(),
    /** The bot's name as it will be. */
    name: z.string().min(1).max(60),
    /**
     * Every setting as it will be, saved as it is. Checked against `BotInput` by the host when it's applied (this module
     * can't load that schema: it would import itself).
     */
    input: z.custom<BotInput>(v => typeof v === 'object' && v !== null),
    /** What changes, in words, one line a setting, for the card: everything set for a new bot. */
    changes: z.array(ProposalChange).max(30),
    /** It changes what the bot may reach or do unasked (apps, access, rules, folders, policy, making bots). */
    sensitive: z.boolean().optional(),
    /** The bot's triggers as they were and as the card shows them, so an answer to an old card changes nothing. */
    appTriggers: z
      .custom<{
        before: NonNullable<BotInput['triggers']>;
        after: NonNullable<BotInput['triggers']>;
      }>(v => typeof v === 'object' && v !== null)
      .optional(),
    /** Why, in the bot's words. */
    reason: z.string().max(500).optional(),
  }),
  z.object({
    domain: z.literal('board'),
    action: z.enum(['send', 'move', 'send_back', 'remove']),
    title: z.string().max(400),
    stage: z.string().max(60).optional(),
    reason: z.string().max(500).optional(),
    /** True when `send` will create a brand-new board card rather than targeting an existing thread. */
    createsCard: z.boolean().optional(),
    /** Destination workspace id bound at proposal time when creating a card or worktree. */
    workspaceId: z.string().max(200).optional(),
    /** Destination workspace name shown on the approval card. */
    workspaceName: z.string().max(200).optional(),
    /** Bound execution placement ('local' | 'cloud') at proposal time. */
    placement: z.enum(['local', 'cloud']).optional(),
    /** True when approving this board action will create a new git worktree. */
    createsWorktree: z.boolean().optional(),
  }),
]);

export const AppProposal = z.preprocess(
  v => normalizeAppProposal(v),
  AppProposalSchema,
);
export type AppProposal = z.infer<typeof AppProposalSchema>;
export type ThreadPlace = z.infer<typeof ThreadPlace>;
export type AppDomain = AppProposal['domain'];

/** The names of the tools that change Boxy's own setup, by domain. */
export const APP_TOOLS = {
  mcp: 'werk_mcp',
  settings: 'werk_settings',
  memory: 'memory',
  worktree: 'werk_worktree',
  workspace: 'werk_workspace',
  thread: 'werk_threads',
  bot: 'werk_bots',
  board: 'werk_board',
} as const satisfies Record<AppDomain, string>;

/** A proposal in one line, for clients that show it as text. */
export function describeProposal(raw: AppProposal): string {
  const p = normalizeAppProposal(raw);
  if (p.domain === 'mcp') return describeMcp(p.request);
  if (p.domain === 'memory') return describeMemory(p);
  if (p.domain === 'worktree' && p.action === 'move_to_project')
    return `Move worktree ${p.worktreeName} from ${p.from} to ${p.to}`;
  if (p.domain === 'worktree')
    return p.action === 'create'
      ? `Move this thread to a new worktree on ${p.branch}${p.groupName ? ` in the project ${p.groupName}` : ''}`
      : `Move this thread to ${p.to}`;
  if (p.domain === 'workspace')
    return p.action === 'update'
      ? `Update ${p.from}'s settings: ${(p.changes ?? []).map(c => c.label.toLowerCase()).join(', ') || 'nothing'}`
      : p.action === 'create'
        ? p.move
          ? `Add the ${p.to} workspace and move this thread there`
          : `Add the ${p.to} workspace`
        : `Move this thread to the ${p.to} workspace`;
  if (p.domain === 'thread')
    return p.action === 'update'
      ? `Update thread "${p.title}": ${(p.changes ?? []).map(c => c.label.toLowerCase()).join(', ') || 'nothing'}`
      : p.action === 'schedule'
        ? `Schedule on the thread ${p.title}: ${p.changes?.[0]?.after ?? p.prompt}`
        : p.action === 'message'
          ? `Message the thread: ${p.title}`
          : `Start a new thread${p.newWorktree ? ` in a new worktree on ${p.newWorktree.branch}` : ''}${p.groupName ? ` in the project ${p.groupName}` : ''}: ${p.title}`;
  if (p.domain === 'bot')
    return p.action === 'create'
      ? `Make a new bot: ${p.name}`
      : `Change ${p.name}'s settings: ${p.changes.map(c => c.label.toLowerCase()).join(', ') || 'nothing'}`;

  if (p.domain === 'board') {
    if (p.action === 'send')
      return `Send "${p.title}" to the board${p.stage ? ` (${p.stage})` : ''}`;
    if (p.action === 'send_back')
      return `Send "${p.title}" back to ${p.stage ?? 'earlier stage'}${p.reason ? `: ${p.reason}` : ''}`;
    if (p.action === 'remove') return `Remove "${p.title}" from the board`;

    return `Move "${p.title}" to ${p.stage ?? 'next stage'}`;
  }

  return describeSettings(p.request, p.subject);
}

function describeMemory(p: Extract<AppProposal, {domain: 'memory'}>): string {
  const where =
    p.scope.kind === 'user'
      ? 'your memory'
      : p.scope.kind === 'repo'
        ? `${p.scope.remote}'s memory`
        : p.scope.kind === 'group'
          ? "this project's memory"
          : "this workspace's memory";

  switch (p.change.kind) {
    case 'add':
      return `Remember in ${where}: ${p.change.fields.text}`;
    case 'update':
      return p.change.fields.text
        ? `Change in ${where}: ${p.current ?? 'an entry'} → ${p.change.fields.text}`
        : `Mark as ${p.change.status ?? 'changed'} in ${where}: ${p.current ?? 'an entry'}`;
    case 'remove':
      return `Forget from ${where}: ${p.current ?? 'an entry'}`;
  }
}

function describeMcp(r: McpProposalRequest): string {
  if (r.type === 'mcp.follow' || r.type === 'mcp.unfollow')
    return `${r.type === 'mcp.follow' ? 'Follow' : 'Stop following'} ${followSubject(r)} from ${r.name} in this thread`;
  if (r.type === 'mcp.trust')
    return `Allow MCP servers from ${r.files.map(f => f.file).join(', ')}`;
  if (!isMcpServerRequest(r)) return r.type;

  switch (r.type) {
    case 'mcp.save':
      return `Set up the MCP server ${r.name}`;
    case 'mcp.remove':
      return `Remove the MCP server ${r.name}`;
    case 'mcp.setDisabled':
      return `Turn ${r.disabled ? 'off' : 'on'} ${r.name}`;
    case 'mcp.signIn':
      return `Sign in to ${r.name}`;
    default:
      return `${r.type} ${r.name}`;
  }
}

function describeSettings(
  r: SettingsRequest,
  subject: string | undefined,
): string {
  switch (r.type) {
    case 'settings.setPolicy':
      return `Change the approval policy to ${APPROVAL_POLICIES[r.policy].label}`;
    case 'settings.addRule':
      return `Always ${r.rule.decision}: ${describeRule(r.rule)}`;
    case 'settings.removeRule':
      return `Stop always ${r.rule.decision === 'allow' ? 'allowing' : 'denying'}: ${describeRule(r.rule)}`;
    case 'settings.selectModel':
      return `Switch to ${subject ?? r.modelId}${r.effort ? ` (${r.effort} effort)` : ''}`;
    case 'settings.addModels':
      return `Add ${subject ?? `${r.models.length} model${r.models.length === 1 ? '' : 's'}`}`;
    case 'settings.updateModel':
      return r.update.name !== undefined ||
        r.update.modelId !== undefined ||
        r.update.contextWindow !== undefined ||
        r.update.reasoning !== undefined
        ? `Edit ${subject ?? r.modelId}`
        : r.update.effort
          ? `Set ${subject ?? r.modelId} to ${r.update.effort} effort`
          : r.update.contextLimit !== undefined
            ? r.update.contextLimit === null
              ? `Let ${subject ?? r.modelId} use its full context window`
              : `Cap ${subject ?? r.modelId}'s context window at ${r.update.contextLimit} tokens`
            : `Change how ${subject ?? r.modelId} connects`;
    case 'settings.setThreadContext':
      return r.contextLimit === null
        ? "Use the model's context window in this thread"
        : `Cap this thread's context window at ${r.contextLimit} tokens`;
    case 'settings.setThreadSubagentModel':
      return r.modelId === null
        ? "Use the app's subagent model in this thread"
        : `Run this thread's subagents on ${subject ?? r.modelId}`;
    case 'settings.setThreadSubagentEffort':
      return r.effort === null
        ? "Run this thread's subagents at their model's effort"
        : `Run this thread's subagents at ${r.effort} effort`;
    case 'settings.setThreadAccess':
      return r.policy
        ? `Change this thread's approval policy to ${APPROVAL_POLICIES[r.policy].label}`
        : r.network
          ? `Change this thread's internet access to ${NETWORK_ACCESS[r.network].label}`
          : `Run this thread at ${r.effort} effort`;
    case 'settings.removeModel':
      return `Remove ${subject ?? r.modelId}`;
    case 'settings.addCredential':
      return `Save an API key for ${subject ?? r.credential.providerId}`;
    case 'settings.updateCredential':
      return `Save a new API key for ${subject ?? 'this credential'}`;
    case 'settings.removeCredential':
      return `Remove the API key for ${subject ?? 'this credential'}`;
    case 'settings.setTheme':
      return `Switch the theme to ${subject ?? r.theme}`;
    case 'settings.setIconTheme':
      return `Switch the file icon theme to ${subject ?? r.iconTheme}`;
  }
}
