import type {
  Attachment,
  ClientMsg,
  CoreEvent,
  ExternalOrigin,
  McpServerState,
} from '@n8n-werk/protocol';
import type {
  ModManifest,
  ModNotifyTone,
  ModPanelSurface,
  ModPanelWhen,
  ModPickOptionView,
  ModRailHeaderAction,
  ModRailNav,
  ModRenderContext,
  ModSettingValue,
  ModStatusPillSlot,
  ModTriggerEventSpec,
  ModUiTone,
} from '@n8n-werk/protocol/host-api/mods';
import type {
  TodoCreateInput,
  TodoItem,
  TodoSourceId,
  TodoUpdateInput,
} from '@n8n-werk/protocol/host-api/todos';
import type {ShowViewInput} from '@n8n-werk/protocol/host-api/views';

/** Minimal bot metadata exposed to host mods. */
/** Filter passed to `ctx.tasks.list(filter?)`. */
export interface ModTaskFilter {
  source?: TodoSourceId;
  workspaceId?: string;
  /** @deprecated Use workspaceId */
  projectId?: string;
  threadId?: string;
  completed?: boolean;
  plannedFor?: string | null;
  query?: string;
}

export interface ModBotInfo {
  id: string;
  name: string;
  job: string;
  threadId: string;
  workspaceId: string;
  /** @deprecated Use workspaceId */
  projectId?: string;
}

/** Bot lifecycle and delegation events emitted to host mods. */
export type BotModEvent =
  | {type: 'created'; bot: ModBotInfo}
  | {type: 'updated'; bot: ModBotInfo; previousName?: string}
  | {type: 'removed'; botId: string; workspaceId?: string; projectId?: string}
  | {type: 'bot-delegated'; fromBotId: string; toBotId: string}
  | {type: 'thread-delegated'; botId: string; threadId: string};

/** Prompt addition returned by a mod's `extendBotPrompt` hook. */
export interface BotPromptAddition {
  text: string;
  /** When true, tells Loop this bot can reach the user outside the desktop app (e.g. via Telegram). */
  externalChannel?: boolean;
}

/** Context passed to a mod's `extendThreadPrompt` hook. */
export interface ModThreadPromptContext {
  threadId: string;
  workspaceId: string;
  /** @deprecated Use workspaceId */
  projectId?: string;
  branch?: string;
  workspaceDirs: ModWorkspaceDir[];
  isBot: boolean;
}

/** Context passed to a mod-registered agent tool's `run` handler. */
interface ModToolRunContext {
  threadId: string;
  workspaceId: string;
  /** @deprecated Use workspaceId */
  projectId?: string;
  workspaceDirs: ModWorkspaceDir[];
  isBot: boolean;
  signal: AbortSignal;
}

/** Payload passed by a host mod to `ctx.triggers.emit(eventId, input)`. */
export interface ModTriggerEmitInput {
  /** One-line summary of what happened, e.g. "Production deploy failed on api-service". */
  summary: string;
  /** Structured key/value lines shown to listening bots under "What happened:". */
  details?: readonly {label: string; value: string}[];
  /** Filterable field values matched against a bot trigger's `match` map (e.g. `{env: "prod"}`). */
  fields?: Record<string, string>;
  /** Optional Werk thread ID related to this event (prevents self-trigger loops). */
  threadId?: string;
}

/** One first-class agent tool registered by a host mod via `ctx.tools.register`. */
export interface ModToolDef {
  /** Tool name (lowercase letters, digits, underscores, hyphens; 1-64 chars). */
  name: string;
  /** Plain-language description shown to the model in the tool catalog. */
  description: string;
  /** JSON Schema (object) describing the tool's input parameters. Defaults to an empty object schema. */
  inputSchema?: Record<string, unknown>;
  /** True when the tool only reads and has no side effects. Defaults to false (subject to approval policy). */
  readOnly?: boolean;
  /** Runs when the model calls this tool. Return a string or plain JSON-serializable value. */
  run: (
    input: Record<string, unknown>,
    context: ModToolRunContext,
  ) => unknown | Promise<unknown>;
}

export interface ModNotifyInput {
  /** Reuses/updates an open notice with the same id. */
  id?: string;
  title: string;
  detail?: string;
  tone?: ModNotifyTone;
  durationMs?: number;
  action?: {label: string; rpcMethod: string; rpcPayload?: unknown};
}

export interface ModOpenFileOptions {
  /** 1-based line number to reveal in the editor. */
  line?: number;
  /** 1-based column number. */
  column?: number;
}

export interface ModConfirmInput {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
}

export interface ModPickInput {
  title: string;
  message?: string;
  placeholder?: string;
  options: ModPickOptionView[];
}

export interface ModPromptInput {
  title: string;
  message?: string;
  placeholder?: string;
  defaultValue?: string;
  confirmLabel?: string;
}

export interface ModDeliverMessage {
  text: string;
  attachments?: Attachment[];
  external?: ExternalOrigin;
}

/** What a mod asks to have written in a new thread's box; the host checks every field. */
export interface ModCreateThreadInput {
  /** Initial title for the thread. */
  title?: string;
  /** Workspace to create the thread in; defaults to the most recently active non-bot workspace. */
  workspaceId?: string;
  /** @deprecated Use workspaceId */
  projectId?: string;
  /** Optional grouping key used by the mod to organize its threads (e.g. an agent or MCP slug). */
  groupKey?: string;
  /** Optional preferred model id. */
  modelId?: string;
  /** Optional MCP server names relevant to this thread. */
  mcpServers?: string[];
  /** Optional system prompt instructions injected into this thread while the mod is active. */
  systemPrompt?: string;
}

export interface ModCreatedThreadInfo {
  id: string;
  title: string;
  workspaceId: string;
  /** @deprecated Use workspaceId */
  projectId?: string;
  groupKey?: string;
  updatedAt: number;
}

export interface ModDraftThreadInput {
  /** The text put in the box, for the user to edit and send. */
  prompt: string;
  /** Workspace to open it in; defaults to the most recently active non-bot workspace when omitted. */
  workspaceId?: string;
  /** @deprecated Use workspaceId */
  projectId?: string;
  /** A command or menu context's threadId: the new thread opens where that one works. */
  threadId?: string;
}

export interface ModSaveAttachmentInput {
  name: string;
  mediaType: string;
  data: Uint8Array;
}

export interface ModThreadOwner {
  bot: ModBotInfo;
  threadTitle?: string;
}

export interface ModWorkspaceDir {
  name: string;
  path: string;
}

export interface ModWorkspaceInfo {
  id: string;
  name: string;
  dirs: string[];
}

interface ModStorageBucket {
  get<T = unknown>(key: string): T | undefined;
  set(key: string, value: unknown): void;
  delete(key: string): void;
  all(): Record<string, unknown>;
}

interface ModWorkspaceSettingsView {
  get<T extends ModSettingValue = ModSettingValue>(key: string): T | undefined;
  all(): Record<string, ModSettingValue | undefined>;
}

export interface ModThreadInfo {
  id: string;
  title: string;
  workspaceId: string;
  /** @deprecated Use workspaceId */
  projectId?: string;
  branch?: string;
  running: boolean;
  updatedAt: number;
}

interface ModMcpToolInfo {
  name: string;
  description?: string;
  readOnly: boolean;
}

export interface ModMcpServerStatus {
  name: string;
  state: McpServerState | 'not-configured';
  signedIn: boolean;
  error?: string;
  tools: ModMcpToolInfo[];
}

export interface ModMcpCallResult {
  ok: boolean;
  text: string;
  structuredContent?: unknown;
  needsAuth?: boolean;
  error?: string;
}

export interface ModMcpCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface ModMcpResourceInfo {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface ModMcpResourceListResult {
  ok: boolean;
  resources: ModMcpResourceInfo[];
  error?: string;
}

export interface ModMcpResourceResult {
  ok: boolean;
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  error?: string;
}

interface ModRailSidebarSlotDef {
  title?: string;
  render?: (
    context: ModRenderContext,
  ) => ShowViewInput | Promise<ShowViewInput>;
  htmlFile?: string;
  renderHtml?: (context: ModRenderContext) => string | Promise<string>;
}

export type ModRailSidebarDef =
  | {mode: 'nav'; nav: ModRailNav}
  | ({mode?: 'slot'} & ModRailSidebarSlotDef);

export interface ModOpenArtifactOptions {
  title?: string;
  instanceKey?: string;
  params?: Record<string, unknown>;
  split?: boolean;
}

export interface ModPanelDef {
  id: string;
  title: string;
  icon?: string;
  badge?: string | number;
  order?: number;
  when?: ModPanelWhen;
  /** The conversations it shows beside: `'thread'` (the default) and/or `'bot'` for bot chats. */
  surfaces?: ModPanelSurface[];
  /** When set, scopes this right-sidebar panel to one of this mod's registered rail pages. */
  railPage?: string;
  /** Declarative ViewSpec renderer (returns a native ShowViewInput). */
  render?: (
    context: ModRenderContext,
  ) => ShowViewInput | Promise<ShowViewInput>;
  /** Relative path to a sandboxed HTML file inside the mod folder (alternative to render). */
  htmlFile?: string;
  /** Inline HTML renderer (alternative to htmlFile / render). */
  renderHtml?: (context: ModRenderContext) => string | Promise<string>;
}

export interface ModArtifactDef {
  id: string;
  title: string;
  description?: string;
  icon?: string;
  order?: number;
  when?: ModPanelWhen;
  render?: (
    context: ModRenderContext,
  ) => ShowViewInput | Promise<ShowViewInput>;
  htmlFile?: string;
  renderHtml?: (context: ModRenderContext) => string | Promise<string>;
}

export interface ModRailPageDef {
  id: string;
  title: string;
  icon?: string;
  badge?: string | number;
  order?: number;
  render?: (
    context: ModRenderContext,
  ) => ShowViewInput | Promise<ShowViewInput>;
  htmlFile?: string;
  renderHtml?: (context: ModRenderContext) => string | Promise<string>;
  /** Optional left sidebar shown in Werk's native sidebar column while this rail page is active. */
  leftSidebar?: ModRailSidebarDef;
  /** Optional compact actions rendered in the top windowbar beside this rail page's title. */
  headerActions?: ModRailHeaderAction[];
}

export interface ModCommandDef {
  id: string;
  title: string;
  subtitle?: string;
  icon?: string;
  group?: string;
  run: (context: ModRenderContext) => unknown | Promise<unknown>;
}

export interface ModThreadBadgeInput {
  id?: string;
  label: string;
  icon?: string;
  tone?: ModUiTone;
  tooltip?: string;
}

export interface ModMenuDef {
  id: string;
  label: string;
  icon?: string;
  run: (context: ModRenderContext) => unknown | Promise<unknown>;
}

export interface ModStatusPillInput {
  slot: ModStatusPillSlot;
  label: string;
  detail?: string;
  icon?: string;
  tone?: ModUiTone;
  /** Shows the pill only when this workspace is active; in every enabled workspace when absent. */
  workspaceId?: string;
  rpcMethod?: string;
  rpcPayload?: unknown;
}

export interface ModComposerBannerInput {
  text: string;
  /** Quieter text after the message. It can change without bringing back a banner the user dismissed. */
  detail?: string;
  icon?: string;
  tone?: ModUiTone;
  /** Shows the banner only in this thread; in every thread when absent. */
  threadId?: string;
  /** Shows the banner only in this workspace; in every enabled workspace when absent. */
  workspaceId?: string;
  action?: {label: string; rpcMethod: string; rpcPayload?: unknown};
}

/**
 * Runtime context passed to a host mod's `onStart(ctx)`.
 * Gives channel and automation mods clean, scoped access to Loop without touching core/host internals.
 */
export interface HostModContext {
  readonly modId: string;
  readonly manifest: ModManifest;
  readonly folderPath: string;
  readonly storage: ModStorageBucket & {
    /** Returns an isolated key-value storage bucket scoped to one workspace. */
    forWorkspace(workspaceId: string): ModStorageBucket;
  };
  readonly secrets: {
    get(key: string): string | undefined;
    has(key: string): boolean;
  };
  /** Typed settings declared in `mod.json` and configured by the user in Settings → Mods. */
  readonly settings: {
    get<T extends ModSettingValue = ModSettingValue>(
      key: string,
      workspaceId?: string,
    ): T | undefined;
    all(workspaceId?: string): Record<string, ModSettingValue | undefined>;
    /** Returns a read view of settings resolved for one workspace (falling back to global values). */
    forWorkspace(workspaceId: string): ModWorkspaceSettingsView;
    onChange(
      fn: (
        changed: Record<string, ModSettingValue | undefined>,
        workspaceId?: string,
      ) => void | Promise<void>,
    ): () => void;
  };
  /** First-class tools exposed to agents in threads and bots via the tool catalog (`mod:<modId>`). Needs `agent.tools`. */
  readonly tools: {
    register(def: ModToolDef): () => void;
  };
  /** Bot trigger events exposed by this mod for bots to subscribe to. Needs `bots.triggers`. */
  readonly triggers: {
    register(def: ModTriggerEventSpec): () => void;
    emit(eventId: string, input: ModTriggerEmitInput): void;
  };
  readonly rpc: {
    handle(
      method: string,
      fn: (payload: unknown) => unknown | Promise<unknown>,
    ): () => void;
  };
  onThreadEvent(
    fn: (threadId: string, event: CoreEvent) => void | Promise<void>,
  ): () => void;
  onTurnFinished(fn: (threadId: string) => void | Promise<void>): () => void;
  onBotEvent(fn: (event: BotModEvent) => void | Promise<void>): () => void;
  extendBotPrompt(
    fn: (bot: ModBotInfo) => string | BotPromptAddition | void,
  ): () => void;
  /** Adds dynamic context to threads (and optionally bots). Needs `threads.prompt`. */
  extendThreadPrompt(
    fn: (context: ModThreadPromptContext) => string | void,
  ): () => void;
  readonly bots: {
    all(): ModBotInfo[];
    get(id: string): ModBotInfo | undefined;
    ofThread(threadId: string): ModBotInfo | undefined;
    deliver(threadId: string, message: ModDeliverMessage): string | null;
  };
  readonly threads: {
    events(threadId: string): readonly CoreEvent[];
    running(threadId: string): boolean;
    owner(threadId: string): ModThreadOwner | undefined;
    respondApproval(
      threadId: string,
      msg: Extract<ClientMsg, {type: 'approval.respond'}>,
    ): Promise<void>;
    saveAttachment(
      threadId: string,
      input: ModSaveAttachmentInput,
    ): Promise<Attachment>;
    workspaceDirs(threadId: string): ModWorkspaceDir[];
    /** Creates a native Werk thread owned by this mod (persisted and retrievable via `listMine`). Needs `threads.create`. */
    create(input?: ModCreateThreadInput): Promise<ModCreatedThreadInfo>;
    /** Lists native Werk threads created by this mod, optionally filtered by `groupKey`. */
    listMine(groupKey?: string): ModCreatedThreadInfo[];
    /**
     * Opens a new thread's page with `prompt` in its box; nothing runs until the user sends it. Only while the mod
     * is handling a command, menu item or RPC call. Needs `threads.draft`.
     */
    draft(input: ModDraftThreadInput): Promise<void>;
  };
  /** Pushes a live event to any mounted UI slot for this mod. */
  emit(event: string, data?: unknown): void;
  /** Registers native UI slots (right/bottom panel tabs, rail pages, commands, thread badges, thread/workspace/Source Control menus, status pills, composer banners). */
  readonly ui: {
    registerPanel(def: ModPanelDef): () => void;
    registerRailPage(def: ModRailPageDef): () => void;
    registerArtifact(def: ModArtifactDef): () => void;
    registerCommand(def: ModCommandDef): () => void;
    registerThreadMenu(def: ModMenuDef): () => void;
    registerWorkspaceMenu(def: ModMenuDef): () => void;
    registerSourceControlMenu(def: ModMenuDef): () => void;
    setThreadBadge(threadId: string, badge: ModThreadBadgeInput | null): void;
    setStatusPill(id: string, pill: ModStatusPillInput | null): void;
    setComposerBanner(id: string, banner: ModComposerBannerInput | null): void;
    /** Shows a native toast notification (with optional RPC action button). Needs `ui.slots`. */
    notify(input: ModNotifyInput): void;
    /** Navigates the window to an existing thread. Only works while handling a command, menu item or RPC call. Needs `ui.slots`. */
    openThread(threadId: string): Promise<void>;
    /** Opens a file tab in the active thread (optionally jumping to a 1-based line). Only works while handling a command, menu item or RPC call. Needs `ui.slots`. */
    openFile(path: string, options?: ModOpenFileOptions): Promise<void>;
    /** Updates the declarative left sidebar for a registered rail page (pass null to clear). Needs `ui.slots`. */
    setRailSidebar(pageId: string, nav: ModRailNav | null): void;
    /** Updates the compact windowbar header actions for a registered rail page. Needs `ui.slots`. */
    setRailHeaderActions(pageId: string, actions: ModRailHeaderAction[]): void;
    /** Binds or clears a native Werk thread to a rail page (keeping the mod's left sidebar active while chatting). Needs `ui.slots`. */
    setRailThread(pageId: string, threadId: string | null): void;
    /** Opens one of this mod's registered right/bottom panels. Only works while handling a command, menu item or RPC call. Needs `ui.slots`. */
    openPanel(panelId: string): Promise<void>;
    /** Closes the right/bottom panel. Only works while handling a command, menu item or RPC call. Needs `ui.slots`. */
    closePanel(): Promise<void>;
    /** Opens one of this mod's registered left rail pages. Only works while handling a command, menu item or RPC call. Needs `ui.slots`. */
    openRailPage(pageId: string): Promise<void>;
    /** Opens one of this mod's registered thread artefact tabs (splittable side-by-side with chat). Needs `ui.slots`. */
    openArtifact(
      artifactId: string,
      options?: ModOpenArtifactOptions,
    ): Promise<void>;
    /** Opens an external http(s) URL in the user's default browser (cross-platform), whatever their web link setting: a link the user clicks follows it. Only works while handling a command, menu item or RPC call. Needs `ui.slots`. */
    openExternal(url: string): Promise<void>;
    /** Shows a native confirm dialog and resolves to true/false. Only works while handling a command, menu item or RPC call. Needs `ui.slots`. */
    confirm(input: ModConfirmInput): Promise<boolean>;
    /** Shows a native option picker dialog and resolves to the chosen value or null if cancelled. Only works while handling a command, menu item or RPC call. Needs `ui.slots`. */
    pick(input: ModPickInput): Promise<string | null>;
    /** Shows a native text input dialog and resolves to the entered string or null if cancelled. Only works while handling a command, menu item or RPC call. Needs `ui.slots`. */
    prompt(input: ModPromptInput): Promise<string | null>;
  };
  /** Read-only workspace metadata, enablement state, and thread listing. */
  readonly workspace: {
    /** Lists available workspaces. Needs `workspace.read`. */
    workspaces(): ModWorkspaceInfo[];
    /** Lists available workspaces. Needs `workspace.read`. */
    list(): ModWorkspaceInfo[];
    /** @deprecated Use workspaces() or list() */
    projects(): ModWorkspaceInfo[];
    threads(workspaceId?: string): ModThreadInfo[];
    /** Workspace IDs this mod is enabled for, or `null` when enabled for all workspaces. */
    enabledIds(): string[] | null;
    /** Whether this mod is enabled for the given workspace. */
    isEnabled(workspaceId: string): boolean;
    /** Fires whenever the user changes which workspaces this mod is enabled for. */
    onEnabledChange(
      fn: (workspaceIds: string[] | null) => void | Promise<void>,
    ): () => void;
  };
  /** Direct access to connected MCP servers declared in `mod.json` (`mcp` / `mcpSlots`). Read needs `mcp.read`; writes need `mcp.write` and user confirmation. */
  readonly mcp: {
    servers(): ModMcpServerStatus[];
    /** Resolves connected server name(s) bound to a portable `mcpSlots` entry in `mod.json`. */
    slot(slotId: string): string[];
    status(server: string): ModMcpServerStatus;
    call(
      server: string,
      tool: string,
      args?: Record<string, unknown>,
      options?: ModMcpCallOptions,
    ): Promise<ModMcpCallResult>;
    listResources(
      server: string,
      options?: ModMcpCallOptions,
    ): Promise<ModMcpResourceListResult>;
    readResource(
      server: string,
      uri: string,
      options?: ModMcpCallOptions,
    ): Promise<ModMcpResourceResult>;
    onChange(fn: () => void | Promise<void>): () => void;
  };
  /** Read, create, update, and link Werk tasks across connected sources. Read needs `tasks.read`; writes need `tasks.write`. */
  readonly tasks: {
    list(filter?: ModTaskFilter): (TodoItem & {
      /** @deprecated Use workspaceId */ projectId?: string | null;
    })[];
    get(id: string):
      | (TodoItem & {
          /** @deprecated Use workspaceId */ projectId?: string | null;
        })
      | undefined;
    forThread(threadId: string): (TodoItem & {
      /** @deprecated Use workspaceId */ projectId?: string | null;
    })[];
    create(
      input: TodoCreateInput & {
        /** @deprecated Use workspaceId */
        projectId?: string;
      },
    ): Promise<
      TodoItem & {/** @deprecated Use workspaceId */ projectId?: string | null}
    >;
    update(
      id: string,
      patch: Omit<TodoUpdateInput, 'id'> & {
        /** @deprecated Use workspaceId */
        projectId?: string | null;
      },
    ): Promise<
      TodoItem & {/** @deprecated Use workspaceId */ projectId?: string | null}
    >;
    linkThread(
      taskId: string,
      threadId: string,
    ): Promise<
      TodoItem & {/** @deprecated Use workspaceId */ projectId?: string | null}
    >;
    unlinkThread(
      taskId: string,
    ): Promise<
      TodoItem & {/** @deprecated Use workspaceId */ projectId?: string | null}
    >;
    onChange(fn: () => void | Promise<void>): () => void;
  };
  readonly log: {
    info(...args: unknown[]): void;
    warn(...args: unknown[]): void;
    error(...args: unknown[]): void;
  };
}

/** Shape exported as default (or returned by `defineHostMod`) from a mod's host entrypoint. */
export interface HostModDefinition {
  onStart?(ctx: HostModContext): void | Promise<void>;
  onStop?(): void | Promise<void>;
}

/** Identity helper for authoring typed host mods. */
export function defineHostMod(def: HostModDefinition): HostModDefinition {
  return def;
}
