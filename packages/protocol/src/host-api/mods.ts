import {z} from 'zod';

import {McpServerName} from '../mcp.ts';
import type {ShowViewInput} from './views.ts';

/** Where a mod lives: user-wide in the Loop data folder, or shared inside a workspace's `.n8n-loop/mods/`. */
export const ModScope = z.enum(['user', 'workspace']);
export type ModScope = z.infer<typeof ModScope>;

/** Lifecycle state of a discovered mod. */
export const ModStatus = z.enum([
  'active',
  'disabled',
  'needs-review',
  'error',
]);
export type ModStatus = z.infer<typeof ModStatus>;

/** One secret a mod asks the user to enter (encrypted on disk; never readable by the agent). */
export const ModSecretSpec = z.object({
  key: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
  label: z.string().min(1).max(80),
  placeholder: z.string().max(120).optional(),
  required: z.boolean().optional(),
});
export type ModSecretSpec = z.infer<typeof ModSecretSpec>;

/** One selectable option for a `select` mod setting. */
export const ModSettingOption = z.object({
  value: z.string().min(1).max(120),
  label: z.string().min(1).max(80),
});
export type ModSettingOption = z.infer<typeof ModSettingOption>;

const ModSettingKey = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);

/** One declarative setting a mod asks the user to configure in Settings → Mods. */
export const ModSettingSpec = z.discriminatedUnion('type', [
  z.object({
    key: ModSettingKey,
    type: z.literal('string'),
    label: z.string().min(1).max(80),
    description: z.string().max(240).optional(),
    placeholder: z.string().max(120).optional(),
    default: z.string().max(2000).optional(),
  }),
  z.object({
    key: ModSettingKey,
    type: z.literal('number'),
    label: z.string().min(1).max(80),
    description: z.string().max(240).optional(),
    placeholder: z.string().max(120).optional(),
    default: z.number().finite().optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    step: z.number().positive().finite().optional(),
  }),
  z.object({
    key: ModSettingKey,
    type: z.literal('boolean'),
    label: z.string().min(1).max(80),
    description: z.string().max(240).optional(),
    default: z.boolean().optional(),
  }),
  z.object({
    key: ModSettingKey,
    type: z.literal('select'),
    label: z.string().min(1).max(80),
    description: z.string().max(240).optional(),
    options: z.array(ModSettingOption).min(1).max(50),
    default: z.string().min(1).max(120).optional(),
  }),
]);
export type ModSettingSpec = z.infer<typeof ModSettingSpec>;

export const ModSettingValue = z.union([
  z.string().max(2000),
  z.number().finite(),
  z.boolean(),
]);
export type ModSettingValue = z.infer<typeof ModSettingValue>;

/** Capabilities a mod declares in `mod.json`, shown in plain language in Settings and review cards. */
export const ModPermission = z.enum([
  'threads.events',
  'threads.deliver',
  'threads.draft',
  'threads.prompt',
  'threads.approvals',
  'threads.attachments',
  'agent.tools',
  'bots.read',
  'bots.events',
  'bots.prompt',
  'ui.slots',
  'browser.open',
  'workspace.read',
  'mcp.read',
  'network',
]);
export type ModPermission = z.infer<typeof ModPermission>;

/** Per-server allowlist of read-only MCP tool names a mod may call (or `["*"]` for all read-only tools on that server). */
export const ModMcpPermissions = z
  .record(McpServerName, z.array(z.string().min(1).max(120)).min(1).max(50))
  .refine(
    record => Object.keys(record).length <= 20,
    'At most 20 MCP servers may be declared.',
  );
export type ModMcpPermissions = z.infer<typeof ModMcpPermissions>;

/** Shape of a mod's `mod.json` manifest on disk. */
export const ModManifest = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  name: z.string().min(1).max(80),
  description: z.string().min(1).max(240),
  icon: z.string().max(64).optional(),
  group: z.string().min(1).max(60).optional(),
  host: z.string().min(1).max(120).optional(),
  settings: z.array(ModSettingSpec).max(30).optional(),
  secrets: z.array(ModSecretSpec).max(20).optional(),
  permissions: z.array(ModPermission).max(20).optional(),
  mcp: ModMcpPermissions.optional(),
});
export type ModManifest = z.infer<typeof ModManifest>;

export const ModGroupId = z.string().min(1).max(64);
export const ModId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

export interface ModGroup {
  id: string;
  name: string;
}

export interface ModFile {
  name: string;
  content: string;
}

export interface ModSecretView {
  key: string;
  label: string;
  placeholder?: string;
  required: boolean;
  /** True when a non-empty encrypted value is saved; raw secret values are never sent to the renderer. */
  isSet: boolean;
}

export type ModSettingView = ModSettingSpec & {
  /** Resolved current value (stored override, or manifest default). */
  value?: ModSettingValue;
  /** True when the user has explicitly saved an override differing from the manifest default. */
  isSet: boolean;
};

export interface ModView {
  id: string;
  name: string;
  description: string;
  icon?: string;
  scope: ModScope;
  workspaceId?: string;
  workspaceName?: string;
  folderPath: string;
  groupId: string;
  enabled: boolean;
  approved: boolean;
  status: ModStatus;
  error?: string;
  errorCount: number;
  permissions: ModPermission[];
  mcp?: Record<string, string[]>;
  settings: ModSettingView[];
  secrets: ModSecretView[];
  hasHost: boolean;
  rpcMethods: string[];
  tools: string[];
  files: ModFile[];
}

export interface ModsView {
  mods: ModView[];
  groups: ModGroup[];
  paused: boolean;
  userDir: string;
}

export const ModSetEnabledInput = z.object({
  id: ModId,
  enabled: z.boolean(),
});
export type ModSetEnabledInput = z.infer<typeof ModSetEnabledInput>;

export const ModSetGroupInput = z.object({
  id: ModId,
  groupId: ModGroupId,
});
export type ModSetGroupInput = z.infer<typeof ModSetGroupInput>;

export const ModSetSecretsInput = z.object({
  id: ModId,
  /** Map of secret key -> new value (empty string clears the secret). */
  secrets: z.record(z.string(), z.string()),
});
export type ModSetSecretsInput = z.infer<typeof ModSetSecretsInput>;

export const ModSetSettingsInput = z.object({
  id: ModId,
  /** Map of setting key -> new value (`null` resets the key to its manifest default). */
  settings: z.record(z.string(), z.union([ModSettingValue, z.null()])),
});
export type ModSetSettingsInput = z.infer<typeof ModSetSettingsInput>;

export const ModCreateGroupInput = z.object({
  name: z.string().trim().min(1).max(60),
});
export type ModCreateGroupInput = z.infer<typeof ModCreateGroupInput>;

export const ModRenameGroupInput = z.object({
  id: ModGroupId,
  name: z.string().trim().min(1).max(60),
});
export type ModRenameGroupInput = z.infer<typeof ModRenameGroupInput>;

export const ModSetGroupEnabledInput = z.object({
  id: ModGroupId,
  enabled: z.boolean(),
});
export type ModSetGroupEnabledInput = z.infer<typeof ModSetGroupEnabledInput>;

export const ModRpcInput = z.object({
  id: ModId,
  method: z.string().min(1).max(80),
  payload: z.unknown().optional(),
});
export type ModRpcInput = z.infer<typeof ModRpcInput>;

/** Semantic tone for mod badges and status pills. */
export const ModUiTone = z.enum(['neutral', 'good', 'warn', 'bad']);
export type ModUiTone = z.infer<typeof ModUiTone>;

/** When a mod right/bottom panel tab should appear. */
export const ModPanelWhen = z.enum(['always', 'git', 'thread']);
export type ModPanelWhen = z.infer<typeof ModPanelWhen>;

/** Where a mod status pill can mount. */
export const ModStatusPillSlot = z.enum([
  'windowbar',
  'composer',
  'sidebar-footer',
  'bots',
]);
export type ModStatusPillSlot = z.infer<typeof ModStatusPillSlot>;

/** A tab contributed by an active mod to the right / bottom dockable panel. */
export interface ModPanelContribution {
  id: string;
  modId: string;
  modName: string;
  title: string;
  icon?: string;
  badge?: string | number;
  order?: number;
  mode: 'view' | 'html';
  when?: ModPanelWhen;
  /** Changes when the mod starts or is reloaded, so an open panel draws again. */
  version?: number;
}

/** A full page contributed by an active mod to the left App Rail. */
export interface ModRailContribution {
  id: string;
  modId: string;
  modName: string;
  title: string;
  icon?: string;
  badge?: string | number;
  order?: number;
  mode: 'view' | 'html';
  /** Changes when the mod starts or is reloaded, so an open page draws again. */
  version?: number;
}

/** A command contributed by an active mod to the Command Palette (Cmd+K). */
export interface ModCommandContribution {
  id: string;
  modId: string;
  modName: string;
  title: string;
  subtitle?: string;
  icon?: string;
  group?: string;
}

/** A compact badge contributed by an active mod to a thread row in the sidebar. */
export interface ModThreadBadgeContribution {
  id: string;
  modId: string;
  threadId: string;
  label: string;
  icon?: string;
  tone?: ModUiTone;
  tooltip?: string;
}

/** An item contributed by an active mod to one of the app's menus. */
export interface ModMenuContribution {
  id: string;
  modId: string;
  modName: string;
  label: string;
  icon?: string;
}

/** A compact status pill contributed by an active mod to the window bar, composer, sidebar footer, or Bots page. */
export interface ModStatusPillContribution {
  id: string;
  modId: string;
  modName: string;
  slot: ModStatusPillSlot;
  label: string;
  detail?: string;
  icon?: string;
  tone?: ModUiTone;
  rpcMethod?: string;
  rpcPayload?: unknown;
}

/** A message with an optional button, contributed by an active mod above the message box. */
export interface ModComposerBannerContribution {
  id: string;
  modId: string;
  modName: string;
  text: string;
  detail?: string;
  icon?: string;
  tone: ModUiTone;
  /** Only shown in this thread; in every thread when absent. */
  threadId?: string;
  action?: {label: string; rpcMethod: string; rpcPayload?: unknown};
}

/** Snapshot of all UI contributions currently registered by active mods. */
export interface ModUiSnapshot {
  /** Active mods allowed to open local tools in the signed-in browser. */
  browserOpenModIds?: string[];
  panels: ModPanelContribution[];
  railPages: ModRailContribution[];
  commands: ModCommandContribution[];
  threadBadges: ModThreadBadgeContribution[];
  threadMenus: ModMenuContribution[];
  workspaceMenus: ModMenuContribution[];
  sourceControlMenus: ModMenuContribution[];
  statusPills: ModStatusPillContribution[];
  composerBanners: ModComposerBannerContribution[];
}

/** Active UI context passed from the renderer when rendering a mod slot or running a mod UI action. */
export const ModRenderContext = z.object({
  threadId: z.string().optional(),
  projectId: z.string().optional(),
  workspacePath: z.string().optional(),
  branch: z.string().optional(),
});
export type ModRenderContext = z.infer<typeof ModRenderContext>;

export const ModUiRenderInput = z.object({
  modId: ModId,
  kind: z.enum(['panel', 'rail']),
  slotId: z.string().min(1).max(80),
  context: ModRenderContext.optional(),
});
export type ModUiRenderInput = z.infer<typeof ModUiRenderInput>;

export type ModUiRenderResult =
  | {kind: 'view'; view: ShowViewInput}
  | {kind: 'html'; html: string; url?: string};

export const ModUiActionInput = z.object({
  modId: ModId,
  kind: z.enum([
    'command',
    'thread-menu',
    'workspace-menu',
    'source-control-menu',
  ]),
  itemId: z.string().min(1).max(80),
  context: ModRenderContext.optional(),
});
export type ModUiActionInput = z.infer<typeof ModUiActionInput>;

export const ModUiErrorInput = z.object({
  id: ModId,
  message: z.string().min(1).max(2000),
});
export type ModUiErrorInput = z.infer<typeof ModUiErrorInput>;

/** A new thread a mod asked to have written for the user: the place whose new-thread page opens, and its text. */
export interface ModThreadDraft {
  modName: string;
  projectId: string;
  worktreeId: string | null;
  placement: 'local' | 'cloud';
  prompt: string;
}

/** Live event pushed by an active host mod via `ctx.emit(event, data)`. */
export interface ModEventPayload {
  modId: string;
  event: string;
  data?: unknown;
}

export type ModNotifyTone = 'info' | 'done' | 'warn' | 'error';

/** A one-shot UI effect requested by an active mod (toast notification or navigation). */
export type ModUiEffect =
  | {
      kind: 'notify';
      modId: string;
      modName: string;
      id?: string;
      title: string;
      detail?: string;
      tone: ModNotifyTone;
      durationMs?: number;
      action?: {label: string; rpcMethod: string; rpcPayload?: unknown};
    }
  | {
      kind: 'open-thread';
      modId: string;
      modName: string;
      threadId: string;
    }
  | {
      kind: 'open-file';
      modId: string;
      modName: string;
      path: string;
      line?: number;
      column?: number;
    }
  | {
      kind: 'open-panel';
      modId: string;
      modName: string;
      panelId: string;
    }
  | {
      kind: 'open-rail';
      modId: string;
      modName: string;
      pageId: string;
    }
  | {
      kind: 'dismiss-prompt';
      modId: string;
      modName: string;
      requestId: string;
    };

export interface ModPickOptionView {
  value: string;
  label: string;
  description?: string;
}

/** An interactive modal prompt requested by a mod while handling a user action. */
export type ModPromptRequest =
  | {
      requestId: string;
      modId: string;
      modName: string;
      kind: 'confirm';
      title: string;
      message?: string;
      confirmLabel?: string;
      cancelLabel?: string;
      destructive?: boolean;
    }
  | {
      requestId: string;
      modId: string;
      modName: string;
      kind: 'pick';
      title: string;
      message?: string;
      placeholder?: string;
      options: ModPickOptionView[];
    }
  | {
      requestId: string;
      modId: string;
      modName: string;
      kind: 'prompt';
      title: string;
      message?: string;
      placeholder?: string;
      defaultValue?: string;
      confirmLabel?: string;
    };

export const ModPromptResponseInput = z.object({
  requestId: z.string().min(1).max(120),
  cancelled: z.boolean(),
  value: z.union([z.string().max(10_000), z.boolean()]).optional(),
});
export type ModPromptResponseInput = z.infer<typeof ModPromptResponseInput>;
