import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash, randomUUID} from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import * as nodeModule from 'node:module';
import {dirname, extname, isAbsolute, join, relative, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

import {
  fail,
  jsonSchema,
  type JSONSchema7,
  ok,
  type Tool,
  type ToolNamespace,
  type Tools,
} from '@n8n-werk/core';
import type {Attachment, ClientMsg, CoreEvent} from '@n8n-werk/protocol';
import type {Bot} from '@n8n-werk/protocol/host-api/bots';
import {
  MOD_BUNDLE_EXTENSION,
  type ModApplyImportResult,
  type ModArtifactContribution,
  type ModCommandContribution,
  type ModImportConflict,
  type ModImportMcpPreflight,
  type ModImportMcpState,
  type ModImportPreview,
  type ModImportPreviewItem,
  type ModComposerBannerContribution,
  type ModEventPayload,
  type ModFile,
  ModManifest,
  type ModNotifyTone,
  type ModPanelContribution,
  type ModPermission,
  type ModPickOptionView,
  type ModPromptRequest,
  type ModPromptResponseInput,
  type ModRailContribution,
  type ModRailHeaderAction,
  type ModRailNav,
  type ModRailSidebar,
  type ModRenderContext,
  type ModScope,
  type ModSettingSpec,
  type ModSettingValue,
  type ModSettingView,
  type ModStatus,
  type ModStatusPillContribution,
  type ModThreadBadgeContribution,
  ModTriggerEventSpec,
  type ModMenuContribution,
  type ModUiActionInput,
  type ModUiEffect,
  type ModUiRenderInput,
  type ModUiRenderResult,
  type ModUiSnapshot,
  type ModsView,
  type ModView,
  type ModWorkspaceOption,
} from '@n8n-werk/protocol/host-api/mods';
import {
  TodoCreateInput,
  type TodoItem,
  TodoUpdateInput,
} from '@n8n-werk/protocol/host-api/todos';
import type {
  BotModTriggerEvent,
  ModTriggerEvent,
} from '@n8n-werk/protocol/host-api/triggers';
import type {ShowViewInput} from '@n8n-werk/protocol/host-api/views';

import {
  collectModFiles,
  countChangedFiles,
  hashModFiles,
  packModBundle,
  type ReadModBundle,
  readModBundle,
  sanitizeBundleFilename,
} from './mod-bundle';
import {
  resolveModHeaderActionIcons,
  resolveModIcon,
  resolveModIconFromFiles,
  resolveModRailNavIcons,
} from './mod-icon';
import {MOD_LINK_SCRIPT} from './mod-link-script';
import {
  createModMcpApi,
  type ModMcpBridge,
  resolveModMcpSlotBindings,
} from './mod-mcp';
import {DEFAULT_GROUP_ID, ModStore} from './mod-store';
import {
  cleanArtifact,
  cleanCommand,
  cleanComposerBanner,
  cleanMenu,
  cleanPanel,
  cleanRailHeaderActions,
  cleanRailNav,
  cleanRailPage,
  cleanStatusPill,
  cleanThreadBadge,
  MOD_UI_LIMITS,
  modUiId,
} from './mod-ui-input';
import {buildModUiKitScript, MOD_UI_KIT_CSS} from './mod-ui-kit';
import type {
  BotModEvent,
  BotPromptAddition,
  HostModContext,
  HostModDefinition,
  ModArtifactDef,
  ModBotInfo,
  ModCommandDef,
  ModComposerBannerInput,
  ModConfirmInput,
  ModCreatedThreadInfo,
  ModCreateThreadInput,
  ModDeliverMessage,
  ModDraftThreadInput,
  ModNotifyInput,
  ModOpenArtifactOptions,
  ModOpenFileOptions,
  ModPanelDef,
  ModPickInput,
  ModWorkspaceInfo,
  ModPromptInput,
  ModRailPageDef,
  ModSaveAttachmentInput,
  ModStatusPillInput,
  ModTaskFilter,
  ModThreadBadgeInput,
  ModThreadInfo,
  ModThreadPromptContext,
  ModToolDef,
  ModTriggerEmitInput,
  ModMenuDef,
  ModThreadOwner,
  ModWorkspaceDir,
} from './types';

/** Failures in a row of the same thing (one panel, one method, one handler) before a mod is turned off. */
const MAX_RUNTIME_ERRORS = 3;
const MAX_WARNINGS = 20;
/** How long a mod gets to draw a panel or page, and to answer a click or call. */
const RENDER_TIMEOUT_MS = 5_000;
const ACTION_TIMEOUT_MS = 30_000;
/** However often mods update their UI, the window hears about it at most this often. */
const UI_PUSH_MS = 100;
const MAX_VIEW_FILES = 12;
const MAX_FILE_BYTES = 64 * 1024;
const VIEWABLE_EXTS = new Set([
  '.json',
  '.ts',
  '.tsx',
  '.mts',
  '.js',
  '.jsx',
  '.mjs',
  '.css',
  '.html',
  '.md',
  '.txt',
]);

export interface WorkspaceModRoot {
  workspaceId: string;
  workspaceName: string;
  dir: string;
}

export interface ModManagerDeps {
  /** Root folder for user-wide mods (e.g. `<dataDir>/mods`). */
  userDir: string;
  /** Workspace roots to scan for `.n8n-loop/mods/` folders. */
  workspaceRoots(): WorkspaceModRoot[];
  /** Called whenever mod list, status, groups, or pause state changes. */
  changed(): void;
  /** Called whenever mod UI contributions (panels, rail pages, commands, badges, menus, pills) change. */
  uiChanged?(): void;
  /** Broadcasts a live event emitted by an active mod via ctx.emit(event, data). */
  emitEvent?(payload: ModEventPayload): void;
  /** Forwards a bot trigger event emitted by an active mod via ctx.triggers.emit(...). */
  emitTrigger?(event: ModTriggerEvent): void;
  /** Stages rendered mod HTML on disk so the preview protocol serves it across processes. */
  stageHtml?(
    html: string,
    opts?: {
      assetsDir?: string;
      assetsRoot?: string;
      exclude?: string[];
      pinKey?: string;
    },
  ): string;
  workspaces?(): ModWorkspaceInfo[];
  threads?(workspaceId?: string): ModThreadInfo[];
  allBots(): ModBotInfo[];
  getBot(id: string): ModBotInfo | undefined;
  botOfThread(threadId: string): ModBotInfo | undefined;
  deliver(threadId: string, message: ModDeliverMessage): string | null;
  events(threadId: string): readonly CoreEvent[];
  running(threadId: string): boolean;
  threadOwner(threadId: string): ModThreadOwner | undefined;
  respondApproval(
    threadId: string,
    msg: Extract<ClientMsg, {type: 'approval.respond'}>,
  ): Promise<void>;
  saveAttachment(
    threadId: string,
    input: ModSaveAttachmentInput,
  ): Promise<Attachment>;
  workspaceDirs(threadId: string): ModWorkspaceDir[];
  hasThread?(threadId: string): boolean;
  draftThread(input: ModDraftThreadInput, modName: string): void;
  createThread?(input: ModCreateThreadInput): ModCreatedThreadInfo;
  threadMeta?(threadId: string):
    | {
        id: string;
        title: string;
        workspaceId: string;
        updatedAt: number;
      }
    | undefined;
  /** Pushes a one-shot UI effect (toast notification or navigation) to the renderer. */
  uiEffect?(effect: ModUiEffect): void;
  /** Pushes an interactive prompt dialog request (confirm/pick/prompt) to the renderer. */
  promptRequest?(request: ModPromptRequest): void;
  mcp?: ModMcpBridge;
  tasks?: {
    list(filter?: ModTaskFilter): TodoItem[];
    get(id: string): TodoItem | undefined;
    forThread(threadId: string): TodoItem[];
    create(input: TodoCreateInput): Promise<TodoItem>;
    update(input: TodoUpdateInput): Promise<TodoItem>;
    linkThread(taskId: string, threadId: string): Promise<TodoItem>;
    unlinkThread(taskId: string): Promise<TodoItem>;
  };
  /** Shorter waits for tests. */
  timeouts?: {renderMs?: number; actionMs?: number};
}

interface DiscoveredMod {
  id: string;
  manifest: ModManifest;
  scope: ModScope;
  workspaceId?: string;
  workspaceName?: string;
  folderPath: string;
  files: ModFile[];
  parseError?: string;
}

interface ActiveMod {
  canOpenBrowserTab: boolean;
  def: HostModDefinition;
  fingerprint: string;
  threadEventHandlers: Set<
    (threadId: string, event: CoreEvent) => void | Promise<void>
  >;
  turnFinishedHandlers: Set<(threadId: string) => void | Promise<void>>;
  botEventHandlers: Set<(event: BotModEvent) => void | Promise<void>>;
  mcpChangeHandlers: Set<() => void | Promise<void>>;
  taskChangeHandlers: Set<() => void | Promise<void>>;
  settingChangeHandlers: Set<
    (
      changed: Record<string, ModSettingValue | undefined>,
      workspaceId?: string,
    ) => void | Promise<void>
  >;
  workspaceEnabledChangeHandlers: Set<
    (workspaceIds: string[] | null) => void | Promise<void>
  >;
  botPromptExtenders: Set<
    (bot: ModBotInfo) => string | BotPromptAddition | void
  >;
  threadPromptExtenders: Set<
    (context: ModThreadPromptContext) => string | void
  >;
  tools: Map<string, ModToolDef>;
  triggerEvents: Map<string, ModTriggerEventSpec>;
  triggerEmitTimestamps: number[];
  rpcHandlers: Map<string, (payload: unknown) => unknown | Promise<unknown>>;
  panels: Map<string, ModPanelDef>;
  railPages: Map<string, ModRailPageDef>;
  artifacts: Map<string, ModArtifactDef>;
  railSidebars: Map<string, ModRailNav>;
  railHeaderActions: Map<string, ModRailHeaderAction[]>;
  railThreads: Map<string, {threadId: string}>;
  commands: Map<string, ModCommandDef>;
  threadMenus: Map<string, ModMenuDef>;
  workspaceMenus: Map<string, ModMenuDef>;
  sourceControlMenus: Map<string, ModMenuDef>;
  threadBadges: Map<string, Map<string, ModThreadBadgeInput>>;
  statusPills: Map<string, ModStatusPillInput>;
  composerBanners: Map<string, ModComposerBannerInput>;
  starting: boolean;
  /** Commands, menu items and RPC calls being handled now: what a user's click runs. */
  handling: number;
  /** Interactive user prompts currently open for this mod (pauses the 30s action timeout). */
  prompting: number;
  /** Changes when the mod starts or is reloaded, so its open panels draw again. */
  version: number;
  /** What is failing now, by what failed; cleared once the same thing works again. */
  failures: Map<unknown, {count: number; error: string}>;
  /** Ends each action the mod is still running, so nobody waits on a mod that has stopped. */
  running: Set<() => void>;
  /** Items the mod asked to show that couldn't be, by item. */
  warnings: Map<string, string>;
}

const MAX_DRAFT = 50_000;
const MAX_TOOLS_PER_MOD = 25;
const MAX_TRIGGER_EVENTS_PER_MOD = 20;
const MAX_TRIGGER_EMITS_PER_MINUTE = 60;
const TRIGGER_RATE_WINDOW_MS = 60_000;
const MAX_TRIGGER_SUMMARY_CHARS = 500;
const MAX_TRIGGER_DETAILS = 20;
const MAX_TRIGGER_DETAIL_LABEL_CHARS = 80;
const MAX_TRIGGER_DETAIL_VALUE_CHARS = 1_000;
const MAX_TRIGGER_FIELDS = 20;
const MAX_TRIGGER_FIELD_KEY_CHARS = 60;
const MAX_TRIGGER_FIELD_VALUE_CHARS = 200;

function cleanTriggerEventDef(def: ModTriggerEventSpec): ModTriggerEventSpec {
  const parsed = ModTriggerEventSpec.safeParse(def);

  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    throw new Error(
      `triggers.register: ${path}${issue?.message ?? 'invalid event spec'}`,
    );
  }

  return structuredClone(parsed.data);
}

function cleanTriggerEmitInput(
  eventId: string,
  input: ModTriggerEmitInput,
): {
  summary: string;
  details: {label: string; value: string}[];
  fields: Record<string, string>;
  threadId?: string;
} {
  if (!input || typeof input !== 'object') {
    throw new Error(
      `triggers.emit("${eventId}"): expected an event payload object.`,
    );
  }

  if (typeof input.summary !== 'string') {
    throw new Error(
      `triggers.emit("${eventId}"): summary must be a non-empty string.`,
    );
  }

  const summary = input.summary
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, MAX_TRIGGER_SUMMARY_CHARS);

  if (!summary) {
    throw new Error(
      `triggers.emit("${eventId}"): summary must be a non-empty string.`,
    );
  }

  const details: {label: string; value: string}[] = [];

  if (Array.isArray(input.details)) {
    for (const item of input.details) {
      if (details.length >= MAX_TRIGGER_DETAILS) break;
      if (!item || typeof item !== 'object') continue;
      const label =
        typeof item.label === 'string'
          ? item.label
              .replace(/[\r\n]+/g, ' ')
              .trim()
              .slice(0, MAX_TRIGGER_DETAIL_LABEL_CHARS)
          : '';

      const value =
        typeof item.value === 'string'
          ? item.value.trim().slice(0, MAX_TRIGGER_DETAIL_VALUE_CHARS)
          : '';

      if (!label || !value) continue;
      details.push({label, value});
    }
  }

  const fields: Record<string, string> = {};

  if (
    input.fields &&
    typeof input.fields === 'object' &&
    !Array.isArray(input.fields)
  ) {
    for (const [rawKey, rawValue] of Object.entries(input.fields)) {
      if (Object.keys(fields).length >= MAX_TRIGGER_FIELDS) break;
      const key = rawKey.trim().slice(0, MAX_TRIGGER_FIELD_KEY_CHARS);
      if (!key || typeof rawValue !== 'string') continue;
      const value = rawValue.trim().slice(0, MAX_TRIGGER_FIELD_VALUE_CHARS);
      if (!value) continue;
      fields[key] = value;
    }
  }

  const threadId =
    typeof input.threadId === 'string' && input.threadId.trim()
      ? input.threadId.trim().slice(0, 120)
      : undefined;

  return {summary, details, fields, ...(threadId ? {threadId} : {})};
}

const MAX_THREAD_PROMPT_CHARS = 4_000;
const MAX_TOOL_OUTPUT_CHARS = 16_000;
const PROMPT_TIMEOUT_MS = 5 * 60_000;
const MOD_TOOL_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const MOD_NOTIFY_TONES = new Set<ModNotifyTone>([
  'info',
  'done',
  'warn',
  'error',
]);

function cleanPlainText(
  value: unknown,
  label: string,
  maxLen: number,
  required = true,
): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new Error(`${label} is required.`);

    return undefined;
  }

  if (typeof value !== 'string') {
    throw new Error(`${label} must be a string.`);
  }

  const trimmed = value.trim();

  if (!trimmed) {
    if (required) throw new Error(`${label} cannot be empty.`);

    return undefined;
  }

  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function resolveModSettings(
  specs: readonly ModSettingSpec[] | undefined,
  stored: Record<string, ModSettingValue>,
): ModSettingView[] {
  if (!specs || specs.length === 0) return [];

  return specs.map(spec => {
    const hasOverride = Object.prototype.hasOwnProperty.call(stored, spec.key);
    const raw = hasOverride ? stored[spec.key] : spec.default;

    return {
      ...spec,
      ...(raw !== undefined ? {value: raw} : {}),
      isSet: hasOverride,
    };
  });
}

function validateSettingValue(
  spec: ModSettingSpec,
  value: ModSettingValue,
): ModSettingValue {
  if (spec.type === 'string') {
    if (typeof value !== 'string') {
      throw new Error(`Setting "${spec.key}" must be a string.`);
    }

    if (value.length > 2000) {
      throw new Error(
        `Setting "${spec.key}" is too long (max 2000 characters).`,
      );
    }

    return value;
  }

  if (spec.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Setting "${spec.key}" must be a finite number.`);
    }

    if (spec.min !== undefined && value < spec.min) {
      throw new Error(`Setting "${spec.key}" must be at least ${spec.min}.`);
    }

    if (spec.max !== undefined && value > spec.max) {
      throw new Error(`Setting "${spec.key}" must be at most ${spec.max}.`);
    }

    return value;
  }

  if (spec.type === 'boolean') {
    if (typeof value !== 'boolean') {
      throw new Error(`Setting "${spec.key}" must be a boolean.`);
    }

    return value;
  }

  if (typeof value !== 'string') {
    throw new Error(`Setting "${spec.key}" must be one of its option values.`);
  }

  if (!spec.options.some(opt => opt.value === value)) {
    throw new Error(`Setting "${spec.key}" has invalid option "${value}".`);
  }

  return value;
}

function cleanModToolDef(raw: unknown): ModToolDef {
  if (!raw || typeof raw !== 'object') {
    throw new Error('tools.register: expected a tool definition object.');
  }

  const def = raw as Partial<ModToolDef>;

  if (typeof def.name !== 'string' || !MOD_TOOL_NAME_RE.test(def.name)) {
    throw new Error(
      'tools.register: tool name must match /^[a-z][a-z0-9_-]{0,63}$/.',
    );
  }

  const description = cleanPlainText(
    def.description,
    'tools.register: description',
    500,
    true,
  )!;

  if (typeof def.run !== 'function') {
    throw new Error(`tools.register("${def.name}"): run must be a function.`);
  }

  let inputSchema: Record<string, unknown> = {type: 'object', properties: {}};

  if (def.inputSchema !== undefined) {
    if (
      !def.inputSchema ||
      typeof def.inputSchema !== 'object' ||
      Array.isArray(def.inputSchema)
    ) {
      throw new Error(
        `tools.register("${def.name}"): inputSchema must be a plain JSON Schema object.`,
      );
    }

    try {
      inputSchema = {
        ...(structuredClone(def.inputSchema) as Record<string, unknown>),
        type: 'object',
      };
    } catch {
      throw new Error(
        `tools.register("${def.name}"): inputSchema must be plain JSON data.`,
      );
    }
  }

  return {
    name: def.name,
    description,
    inputSchema,
    readOnly: Boolean(def.readOnly),
    run: def.run,
  };
}

function parseNotifyInput(
  raw: unknown,
  modId: string,
  modName: string,
): Extract<ModUiEffect, {kind: 'notify'}> {
  if (!raw || typeof raw !== 'object') {
    throw new Error('ui.notify: expected an object with a title.');
  }

  const input = raw as Partial<ModNotifyInput>;
  const title = cleanPlainText(input.title, 'ui.notify: title', 160, true)!;
  const detail = cleanPlainText(input.detail, 'ui.notify: detail', 400, false);
  const id = cleanPlainText(input.id, 'ui.notify: id', 80, false);
  const tone: ModNotifyTone =
    input.tone && MOD_NOTIFY_TONES.has(input.tone) ? input.tone : 'info';

  const durationMs =
    typeof input.durationMs === 'number' &&
    Number.isFinite(input.durationMs) &&
    input.durationMs > 0
      ? Math.min(Math.max(Math.round(input.durationMs), 1_000), 30_000)
      : undefined;

  let action:
    | {label: string; rpcMethod: string; rpcPayload?: unknown}
    | undefined;

  if (input.action !== undefined) {
    if (!input.action || typeof input.action !== 'object') {
      throw new Error('ui.notify: action must be an object.');
    }

    const label = cleanPlainText(
      input.action.label,
      'ui.notify: action.label',
      48,
      true,
    )!;

    const rpcMethod = cleanPlainText(
      input.action.rpcMethod,
      'ui.notify: action.rpcMethod',
      80,
      true,
    )!;

    let rpcPayload: unknown;

    if (input.action.rpcPayload !== undefined) {
      try {
        rpcPayload = structuredClone(input.action.rpcPayload);
      } catch {
        throw new Error('ui.notify: action.rpcPayload must be plain data.');
      }
    }

    action = {
      label,
      rpcMethod,
      ...(rpcPayload !== undefined ? {rpcPayload} : {}),
    };
  }

  return {
    kind: 'notify',
    modId,
    modName,
    ...(id ? {id} : {}),
    title,
    ...(detail ? {detail} : {}),
    tone,
    ...(durationMs !== undefined ? {durationMs} : {}),
    ...(action ? {action} : {}),
  };
}

function parseOpenFileInput(
  path: unknown,
  options?: unknown,
): {path: string; line?: number; column?: number} {
  const cleanPath = cleanPlainText(path, 'ui.openFile: path', 1000, true)!;
  let line: number | undefined;
  let column: number | undefined;

  if (options !== undefined) {
    if (!options || typeof options !== 'object') {
      throw new Error('ui.openFile: options must be an object.');
    }

    const opts = options as Partial<ModOpenFileOptions>;

    if (opts.line !== undefined) {
      if (
        typeof opts.line !== 'number' ||
        !Number.isInteger(opts.line) ||
        opts.line < 1
      ) {
        throw new Error('ui.openFile: line must be a positive integer.');
      }

      line = opts.line;
    }

    if (opts.column !== undefined) {
      if (
        typeof opts.column !== 'number' ||
        !Number.isInteger(opts.column) ||
        opts.column < 1
      ) {
        throw new Error('ui.openFile: column must be a positive integer.');
      }

      column = opts.column;
    }
  }

  return {
    path: cleanPath,
    ...(line !== undefined ? {line} : {}),
    ...(column !== undefined ? {column} : {}),
  };
}

/** Checks what a mod passed to `ctx.threads.draft`, which arrives from untyped JS. */
function parseDraftInput(input: unknown): ModDraftThreadInput {
  if (!input || typeof input !== 'object')
    throw new Error('threads.draft: expected an object with a prompt.');
  const raw = input as Record<string, unknown>;

  for (const key of ['prompt', 'workspaceId', 'projectId', 'threadId'])
    if (raw[key] !== undefined && typeof raw[key] !== 'string')
      throw new Error(`threads.draft: ${key} must be a string.`);

  const {prompt, workspaceId, projectId, threadId} =
    raw as Partial<ModDraftThreadInput> & {projectId?: string};

  const resolvedWorkspaceId = workspaceId ?? projectId;
  const text = prompt?.trim();
  if (!text) throw new Error('threads.draft: prompt is required.');
  if (text.length > MAX_DRAFT)
    throw new Error(
      `threads.draft: prompt is longer than ${MAX_DRAFT} characters.`,
    );

  return {
    prompt: text,
    ...(resolvedWorkspaceId && {workspaceId: resolvedWorkspaceId}),
    ...(threadId && {threadId}),
  };
}

/** The mod didn't answer in time. What it was doing may still finish. */
class ModTimeoutError extends Error {}

/** The mod was turned off or reloaded while it was working. */
class ModStoppedError extends Error {}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;

  return String(err);
}

function readModFiles(folderPath: string): ModFile[] {
  const files: ModFile[] = [];

  try {
    const entries = readdirSync(folderPath, {withFileTypes: true});
    entries.sort((a, b) => {
      if (a.name === 'mod.json') return -1;
      if (b.name === 'mod.json') return 1;

      return a.name.localeCompare(b.name);
    });

    for (const entry of entries) {
      if (files.length >= MAX_VIEW_FILES) break;
      if (!entry.isFile()) continue;
      if (entry.name.startsWith('.')) continue;
      if (!VIEWABLE_EXTS.has(extname(entry.name).toLowerCase())) continue;

      const full = join(folderPath, entry.name);

      try {
        const st = statSync(full);
        if (st.size > MAX_FILE_BYTES) continue;
        files.push({
          name: entry.name,
          content: readFileSync(full, 'utf8'),
        });
      } catch {
        // Ignore unreadable files.
      }
    }
  } catch {
    // Folder may have been deleted between scan and read.
  }

  return files;
}

const MOD_CACHE_PREFIX = '.boxy-mod-cache-';
const LEGACY_MOD_CACHE_PREFIX = '.n8n-loop-mod-cache-';
const MOD_START_TIMEOUT_MS = 15_000;
const MOD_RELOAD_PARAM = 'werkModV';
let modResolveHookInstalled = false;

/**
 * Propagates `?werkModV=<n>` from a mod entrypoint to every local `file://` dependency it imports
 * (excluding `node_modules`), so hot-reloading a mod also reloads edited helper modules.
 */
function ensureModResolveHook(): void {
  if (modResolveHookInstalled || typeof nodeModule.registerHooks !== 'function')
    return;
  modResolveHookInstalled = true;
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      const res = nextResolve(specifier, context);
      if (!context.parentURL || !res.url.startsWith('file:')) return res;

      try {
        const parent = new URL(context.parentURL);
        const version = parent.searchParams.get(MOD_RELOAD_PARAM);
        if (!version) return res;

        const target = new URL(res.url);

        if (
          target.searchParams.has(MOD_RELOAD_PARAM) ||
          target.pathname.toLowerCase().includes('/node_modules/')
        ) {
          return res;
        }

        target.searchParams.set(MOD_RELOAD_PARAM, version);

        return {...res, url: target.href};
      } catch {
        return res;
      }
    },
  });
}

const MAX_MOD_LOGS = 100;
const MAX_MOD_LOG_MESSAGE_CHARS = 2_000;
const FINGERPRINT_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
]);

const MAX_FINGERPRINT_DEPTH = 4;
const MAX_FINGERPRINT_FILES = 200;

export interface ModLogEntry {
  at: number;
  level: 'info' | 'warn' | 'error';
  source: 'host' | 'ui';
  message: string;
}

function formatLogArgs(args: unknown[]): string {
  return args
    .map(arg => {
      if (typeof arg === 'string') return arg;
      if (arg instanceof Error) return arg.stack ?? arg.message;

      try {
        return JSON.stringify(arg);
      } catch {
        return String(arg);
      }
    })
    .join(' ');
}

function isInsideDir(root: string, target: string): boolean {
  const rel = relative(root, target);

  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
  message = `${label} timed out after ${ms}ms.`,
): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      rejectPromise(new ModTimeoutError(message));
    }, ms);

    timer.unref?.();

    promise.then(
      val => {
        clearTimeout(timer);
        resolvePromise(val);
      },
      err => {
        clearTimeout(timer);
        rejectPromise(err);
      },
    );
  });
}

function safeResolveEntry(folderPath: string, rel: string): string {
  const root = resolve(folderPath);
  const full = resolve(root, rel);

  if (!isInsideDir(root, full)) {
    throw new Error(`Mod entrypoint "${rel}" escapes its folder.`);
  }

  // Also guard against symlinks inside the mod folder pointing outside it.
  if (existsSync(root) && existsSync(full)) {
    const realRoot = realpathSync(root);
    const realFull = realpathSync(full);

    if (!isInsideDir(realRoot, realFull)) {
      throw new Error(`Mod entrypoint "${rel}" resolves outside its folder.`);
    }

    return realFull;
  }

  return full;
}

/**
 * Discovers, persists, loads, isolates, and dispatches hooks to host mods.
 */
function normalizeModRenderContext(
  context?: ModRenderContext,
): ModRenderContext {
  const base = context ?? {};
  const workspaceId = base.workspaceId ?? base.projectId;

  return workspaceId ? {...base, workspaceId, projectId: workspaceId} : base;
}

function wrapModSlotHtml(
  rawHtml: string,
  context: ModRenderContext,
  canOpenBrowserTab: boolean,
): string {
  const safeCtx = JSON.stringify(normalizeModRenderContext(context)).replace(
    /</g,
    '\\u003c',
  );

  const uiKitScript = buildModUiKitScript();
  const injected = `<style id="n8n-werk-mod-theme">html,body{margin:0;padding:0;background:var(--color-canvas,transparent);color:var(--color-ink,inherit);font-family:var(--font-sans,system-ui,sans-serif);font-size:13px;line-height:1.45;}*{box-sizing:border-box;}${MOD_UI_KIT_CSS}</style>
<script>
(function(){
  var params = new URLSearchParams(location.search);
  var metaNonce = document.querySelector('meta[name="loop-mod-nonce"]');
  var NONCE = params.get('nonce') || (metaNonce ? metaNonce.getAttribute('content') || '' : '');
  var seq = 0;
  var pending = new Map();
  var listeners = new Set();
  function applyTheme(vars, mode) {
    if (!vars || typeof vars !== 'object') return;
    var root = document.documentElement;
    if (mode) root.dataset.colorMode = mode;
    for (var k in vars) {
      if (Object.prototype.hasOwnProperty.call(vars, k) && vars[k]) {
        root.style.setProperty(k, vars[k]);
      }
    }
    root.style.colorScheme = mode === 'dark' ? 'dark' : 'light';
  }
  window.addEventListener('message', function(e) {
    var d = e.data;
    if (!d || d.__loopModNonce !== NONCE) return;
    if (d.type === 'theme') {
      applyTheme(d.vars, d.colorMode);
      return;
    }
    if (d.type === 'rpc-res') {
      var p = pending.get(d.reqId);
      if (!p) return;
      pending.delete(d.reqId);
      if (d.ok) p.resolve(d.value);
      else p.reject(new Error(d.error || 'RPC failed'));
    } else if (d.type === 'event') {
      listeners.forEach(function(fn) {
        try { fn(d.event, d.data); } catch (_) {}
      });
    }
  });
  function request(type, method, payload) {
    return new Promise(function(resolve, reject) {
      var reqId = ++seq;
      pending.set(reqId, { resolve: resolve, reject: reject });
      window.parent.postMessage({ __loopModNonce: NONCE, type: type, reqId: reqId, method: method, payload: payload }, '*');
    });
  }
  window.n8nWerkMod = {
    context: ${safeCtx},
    ${canOpenBrowserTab ? "openBrowserTab: function(url) { return request('open-browser-tab', null, url); }," : ''}
    rpc: function(method, payload) {
      return request('rpc', method, payload);
    },
    onEvent: function(fn) {
      listeners.add(fn);
      return function() { listeners.delete(fn); };
    }
  };
  // Legacy alias for mods written before the n8n Loop -> n8n Werk rename.
  window.n8nLoopMod = window.n8nWerkMod;
  ${MOD_LINK_SCRIPT}
  var reportedErrors = 0;
  function reportUiError(msg) {
    if (!NONCE || reportedErrors >= 20) return;
    reportedErrors++;
    try {
      window.parent.postMessage({ __loopModNonce: NONCE, type: 'ui-error', message: String(msg || 'Unknown error').slice(0, 1000) }, '*');
    } catch (_) {}
  }
  window.addEventListener('error', function(e) {
    var el = e.target;
    if (el && el !== window && (el.src || el.href)) {
      reportUiError('Failed to load asset: ' + (el.src || el.href));
      return;
    }
    reportUiError(e.error ? (e.error.stack || e.error.message || e.error) : e.message);
  }, true);
  window.addEventListener('unhandledrejection', function(e) {
    var r = e.reason;
    reportUiError(r ? (r.stack || r.message || r) : 'Unhandled promise rejection');
  });
  window.parent.postMessage({ __loopModNonce: NONCE, type: 'ready' }, '*');
})();
${uiKitScript}
</script>`;

  if (/<head[^>]*>/i.test(rawHtml)) {
    return rawHtml.replace(
      /<head([^>]*)>/i,
      (_, attrs: string) => `<head${attrs}>${injected}`,
    );
  }

  if (/<html[^>]*>/i.test(rawHtml)) {
    return rawHtml.replace(
      /<html([^>]*)>/i,
      (_, attrs: string) =>
        `<html${attrs}><head><meta charset="utf-8">${injected}</head>`,
    );
  }

  return `<!doctype html><html><head><meta charset="utf-8">${injected}</head><body>${rawHtml}</body></html>`;
}

export class ModManager {
  private readonly discovered = new Map<string, DiscoveredMod>();
  private readonly active = new Map<string, ActiveMod>();
  private readonly logs = new Map<string, ModLogEntry[]>();
  private readonly runtimeErrors = new Map<
    string,
    {
      error: string;
      count: number;
      fingerprint: string;
      wasAutoDisabled?: boolean;
    }
  >();
  private loadSeq = 0;
  // From the clock, so a window that outlives the host doesn't see an old number again.
  private uiVersion = Date.now();
  private uiPushTimer: ReturnType<typeof setTimeout> | null = null;
  private uiPushWaiting = false;
  private started = false;
  private readonly toolChangeListeners = new Set<() => void>();
  private readonly actionTimerStorage = new AsyncLocalStorage<{
    pause: () => void;
    resume: () => void;
  }>();

  private readonly pendingPrompts = new Map<
    string,
    {
      modId: string;
      modName: string;
      kind: 'confirm' | 'pick' | 'prompt';
      resolve: (res: ModPromptResponseInput) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(
    private readonly store: ModStore,
    private readonly deps: ModManagerDeps,
  ) {}

  get userDir(): string {
    return this.deps.userDir;
  }

  /** Scans mod folders and starts every enabled, approved mod (unless globally paused). */
  async start(): Promise<void> {
    this.started = true;
    this.scan();

    if (!this.store.paused) {
      await this.syncAllActive();
    }

    this.deps.changed();
    this.deps.uiChanged?.();
  }

  /** Stops every running mod and flushes persisted state. */
  async stop(): Promise<void> {
    this.started = false;
    const ids = [...this.active.keys()];
    await Promise.allSettled(ids.map(id => this.stopMod(id)));
    await this.store.flush();
    this.deps.changed();
    if (this.uiPushTimer) clearTimeout(this.uiPushTimer);
    this.uiPushTimer = null;
    this.uiPushWaiting = false;
    this.deps.uiChanged?.();
  }

  /** Tells the window mod UI changed: at once, then at most every `UI_PUSH_MS` while updates keep coming. */
  private pushUi(): void {
    if (this.uiPushTimer) {
      this.uiPushWaiting = true;

      return;
    }

    this.uiPushTimer = setTimeout(() => {
      this.uiPushTimer = null;
      if (!this.uiPushWaiting) return;
      this.uiPushWaiting = false;
      this.pushUi();
    }, UI_PUSH_MS);

    this.uiPushTimer.unref?.();
    this.deps.uiChanged?.();
  }

  /** Rescans disk and reconciles active mods. Pass `forceIds` to force-restart specific mods even if mtimes match. */
  async refresh(opts?: {forceIds?: string[]}): Promise<ModsView> {
    this.scan();

    if (this.started) {
      const force = opts?.forceIds?.length ? new Set(opts.forceIds) : undefined;
      await this.syncAllActive(undefined, force);

      // A panel's HTML file isn't part of what restarts a mod, so a reload redraws them all.
      for (const active of this.active.values()) {
        active.version = ++this.uiVersion;
      }

      this.pushUi();
    }

    this.deps.changed();

    return this.view();
  }

  private appendLog(
    modId: string,
    level: ModLogEntry['level'],
    source: ModLogEntry['source'],
    message: string,
  ): void {
    const trimmed =
      message.length > MAX_MOD_LOG_MESSAGE_CHARS
        ? `${message.slice(0, MAX_MOD_LOG_MESSAGE_CHARS)}…`
        : message;

    let buf = this.logs.get(modId);

    if (!buf) {
      buf = [];
      this.logs.set(modId, buf);
    }

    buf.push({at: Date.now(), level, source, message: trimmed});

    if (buf.length > MAX_MOD_LOGS) {
      buf.splice(0, buf.length - MAX_MOD_LOGS);
    }
  }

  /** Records a runtime error reported by a mod's sandboxed HTML UI slot. */
  recordUiError(modId: string, message: string): void {
    if (!this.discovered.has(modId)) return;
    const text = String(message || 'Unknown UI error').trim();
    if (!text) return;
    this.appendLog(modId, 'error', 'ui', text);
  }

  /** Returns recent host logs and UI errors for one mod (or all mods when `modId` is omitted). */
  getLogs(
    modId?: string,
    opts?: {limit?: number; clear?: boolean},
  ): Array<ModLogEntry & {modId: string}> {
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
    const entries: Array<ModLogEntry & {modId: string}> = [];

    if (modId) {
      const buf = this.logs.get(modId) ?? [];
      for (const e of buf) entries.push({...e, modId});
      if (opts?.clear) this.logs.delete(modId);
    } else {
      for (const [id, buf] of this.logs.entries()) {
        for (const e of buf) entries.push({...e, modId: id});
      }

      entries.sort((a, b) => a.at - b.at);
      if (opts?.clear) this.logs.clear();
    }

    return entries.slice(-limit);
  }

  /** Asks the renderer to open a mod's rail page or panel (defaults to the first rail page, then first panel). */
  openSlot(
    modId: string,
    opts?: {kind?: 'panel' | 'rail' | 'artifact'; slotId?: string},
  ): {kind: 'panel' | 'rail' | 'artifact'; slotId: string; title: string} {
    const active = this.active.get(modId);
    const item = this.discovered.get(modId);

    if (!active || !item) {
      throw new Error(`Mod "${modId}" is not active.`);
    }

    const modName = item.manifest.name;

    const pickRail = () => {
      if (opts?.slotId) {
        const def = active.railPages.get(opts.slotId);

        if (!def) {
          throw new Error(`Mod "${modId}" has no rail page "${opts.slotId}".`);
        }

        return def;
      }

      return active.railPages.values().next().value;
    };

    const pickPanel = () => {
      if (opts?.slotId) {
        const def = active.panels.get(opts.slotId);

        if (!def) {
          throw new Error(`Mod "${modId}" has no panel "${opts.slotId}".`);
        }

        return def;
      }

      return active.panels.values().next().value;
    };

    const pickArtifact = () => {
      if (opts?.slotId) {
        const def = active.artifacts.get(opts.slotId);

        if (!def) {
          throw new Error(`Mod "${modId}" has no artifact "${opts.slotId}".`);
        }

        return def;
      }

      return active.artifacts.values().next().value;
    };

    if (opts?.kind === 'rail') {
      const rail = pickRail();
      if (!rail) throw new Error(`Mod "${modId}" registers no rail pages.`);
      this.deps.uiEffect?.({
        kind: 'open-rail',
        modId,
        modName,
        pageId: rail.id,
      });

      return {kind: 'rail', slotId: rail.id, title: rail.title};
    }

    if (opts?.kind === 'artifact') {
      const artifact = pickArtifact();
      if (!artifact) throw new Error(`Mod "${modId}" registers no artifacts.`);
      this.deps.uiEffect?.({
        kind: 'open-artifact',
        modId,
        modName,
        artifactId: artifact.id,
        title: artifact.title,
      });

      return {kind: 'artifact', slotId: artifact.id, title: artifact.title};
    }

    if (opts?.kind === 'panel') {
      const panel = pickPanel();
      if (!panel) throw new Error(`Mod "${modId}" registers no panels.`);
      this.deps.uiEffect?.({
        kind: 'open-panel',
        modId,
        modName,
        panelId: panel.id,
      });

      return {kind: 'panel', slotId: panel.id, title: panel.title};
    }

    const rail = opts?.slotId
      ? active.railPages.get(opts.slotId)
      : active.railPages.values().next().value;

    if (rail) {
      this.deps.uiEffect?.({
        kind: 'open-rail',
        modId,
        modName,
        pageId: rail.id,
      });

      return {kind: 'rail', slotId: rail.id, title: rail.title};
    }

    const panel = opts?.slotId
      ? active.panels.get(opts.slotId)
      : active.panels.values().next().value;

    if (panel) {
      this.deps.uiEffect?.({
        kind: 'open-panel',
        modId,
        modName,
        panelId: panel.id,
      });

      return {kind: 'panel', slotId: panel.id, title: panel.title};
    }

    throw new Error(`Mod "${modId}" registers no panels or rail pages.`);
  }

  /** Current snapshot of all mods, groups, and global pause state for the renderer. */
  view(): ModsView {
    const mods: ModView[] = [];

    for (const item of this.discovered.values()) {
      const rec = this.store.record(item.id);
      const active = this.active.get(item.id);
      const errState = this.runtimeErrors.get(item.id);
      const approved = this.isApproved(item, rec);
      const enabled = Boolean(rec?.enabled && approved);

      let status: ModStatus;
      let error: string | undefined;
      let errorCount = 0;

      if (item.parseError) {
        status = 'error';
        error = item.parseError;
        errorCount = 1;
      } else if (!approved) {
        // Before the last error: a mod edited since it failed needs approval, not another try.
        status = 'needs-review';
      } else if (errState) {
        status = 'error';
        error = errState.error;
        errorCount = errState.count;
      } else if (enabled && !this.store.paused) {
        status = 'active';

        // The latest failure still standing, or else something it couldn't show.
        for (const failure of active?.failures.values() ?? []) {
          errorCount = Math.max(errorCount, failure.count);
          error = failure.error;
        }

        error ??= active?.warnings.values().next().value;
      } else {
        status = 'disabled';
      }

      mods.push({
        id: item.id,
        name: item.manifest.name,
        description: item.manifest.description,
        ...(() => {
          const icon = resolveModIcon(item.folderPath, item.manifest.icon);

          return icon ? {icon} : {};
        })(),
        scope: item.scope,
        ...(item.workspaceId ? {workspaceId: item.workspaceId} : {}),
        ...(item.workspaceName ? {workspaceName: item.workspaceName} : {}),
        folderPath: item.folderPath,
        groupId: rec?.groupId ?? DEFAULT_GROUP_ID,
        enabled,
        ...(rec?.enabledWorkspaces !== undefined
          ? {enabledWorkspaces: [...rec.enabledWorkspaces]}
          : {}),
        approved,
        status,
        ...(error ? {error} : {}),
        errorCount,
        permissions: item.manifest.permissions ?? [],
        ...(item.manifest.mcp ? {mcp: item.manifest.mcp} : {}),
        ...(item.manifest.mcpSlots?.length
          ? {
              mcpSlots: resolveModMcpSlotBindings(
                item.manifest.mcpSlots,
                this.deps.mcp,
              ),
            }
          : {}),
        settings: resolveModSettings(
          item.manifest.settings,
          this.store.allSettings(item.id),
        ),
        ...(() => {
          const wsSettings = this.store.allWorkspaceSettingOverrides(item.id);

          return wsSettings ? {workspaceSettings: wsSettings} : {};
        })(),
        secrets: (item.manifest.secrets ?? []).map(s => ({
          key: s.key,
          label: s.label,
          ...(s.placeholder ? {placeholder: s.placeholder} : {}),
          required: Boolean(s.required),
          isSet: this.store.hasSecret(item.id, s.key),
        })),
        hasHost: Boolean(item.manifest.host),
        rpcMethods: active ? [...active.rpcHandlers.keys()].sort() : [],
        tools: active ? [...active.tools.keys()].sort() : [],
        triggerEvents: active ? [...active.triggerEvents.values()] : [],
        files: item.files,
      });
    }

    mods.sort((a, b) => a.name.localeCompare(b.name));

    const seenWorkspaces = new Set<string>();
    const workspaces: ModWorkspaceOption[] = [];

    for (const w of this.deps.workspaces?.() ?? []) {
      if (seenWorkspaces.has(w.id)) continue;
      seenWorkspaces.add(w.id);
      workspaces.push({id: w.id, name: w.name});
    }

    for (const b of this.deps.allBots()) {
      const botWsId = b.workspaceId ?? b.projectId;
      if (!botWsId || seenWorkspaces.has(botWsId)) continue;
      seenWorkspaces.add(botWsId);
      workspaces.push({id: botWsId, name: b.name, isBot: true});
    }

    return {
      mods,
      groups: this.store.groups,
      workspaces,
      paused: this.store.paused,
      userDir: this.deps.userDir,
    };
  }

  folderPath(modId?: string): string {
    if (!modId) {
      mkdirSync(this.deps.userDir, {recursive: true});

      return this.deps.userDir;
    }

    const found = this.discovered.get(modId);
    if (!found) throw new Error(`Mod "${modId}" not found.`);

    return found.folderPath;
  }

  async setEnabled(modId: string, enabled: boolean): Promise<ModsView> {
    const item = this.discovered.get(modId);
    if (!item) throw new Error(`Mod "${modId}" not found.`);
    // An unreadable manifest only blocks turning a mod on.
    if (enabled && item.parseError) throw new Error(item.parseError);

    const rec = this.store.record(modId);
    const approved = this.isApproved(item, rec);

    if (enabled && !approved) {
      throw new Error(
        'Review and approve this workspace mod before enabling it.',
      );
    }

    if (enabled) this.runtimeErrors.delete(modId);
    this.store.updateRecord(modId, {enabled});

    if (this.started) {
      if (enabled && !this.store.paused) {
        await this.startMod(item);
      } else {
        await this.stopMod(modId);
      }
    }

    this.deps.changed();

    return this.view();
  }

  /** Whether an active mod is enabled for the given workspace (or globally when no restriction is set). */
  isEnabledForWorkspace(modId: string, workspaceId?: string): boolean {
    if (this.store.paused || !this.active.has(modId)) return false;
    const scoped = this.store.record(modId)?.enabledWorkspaces;
    if (scoped === undefined) return true;
    if (!workspaceId) return false;

    return scoped.includes(workspaceId);
  }

  /** Whether an active mod is allowed to interact with the given bot based on workspace restrictions. */
  isEnabledForBot(
    modId: string,
    bot: Pick<Bot, 'workspaceId' | 'workspaces'>,
  ): boolean {
    if (this.store.paused || !this.active.has(modId)) return false;
    const scoped = this.store.record(modId)?.enabledWorkspaces;
    if (scoped === undefined) return true;
    if (this.isEnabledForWorkspace(modId, bot.workspaceId)) return true;

    return Boolean(
      bot.workspaces?.some(ws => this.isEnabledForWorkspace(modId, ws)),
    );
  }

  /** Restricts a mod to specific workspace IDs, or clears the restriction (`null`) for all workspaces. */
  setWorkspaces(modId: string, workspaceIds: string[] | null): ModsView {
    const item = this.discovered.get(modId);
    if (!item) throw new Error(`Mod "${modId}" not found.`);

    const normalized =
      workspaceIds === null
        ? null
        : [...new Set(workspaceIds.map(id => id.trim()).filter(Boolean))];

    const prev = this.store.record(modId)?.enabledWorkspaces;
    const unchanged =
      normalized === null
        ? prev === undefined
        : prev !== undefined &&
          prev.length === normalized.length &&
          prev.every((id, idx) => id === normalized[idx]);

    if (unchanged) {
      return this.view();
    }

    this.store.setEnabledWorkspaces(modId, normalized);

    const active = this.active.get(modId);

    if (active && !this.store.paused) {
      this.pushTools();
      const snapshot = normalized === null ? null : [...normalized];

      for (const fn of active.workspaceEnabledChangeHandlers) {
        this.runSafe(modId, active, fn, () => fn(snapshot));
      }
    }

    this.deps.uiChanged?.();
    this.deps.changed();

    return this.view();
  }

  /** Cleans up persisted per-workspace mod state when a workspace is deleted. */
  onWorkspaceDeleted(workspaceId: string): void {
    const clean = workspaceId.trim();
    if (!clean) return;

    const {changed, affectedEnablementModIds} =
      this.store.pruneWorkspace(clean);

    if (!changed) return;

    if (!this.store.paused && affectedEnablementModIds.length > 0) {
      this.pushTools();

      for (const modId of affectedEnablementModIds) {
        const active = this.active.get(modId);
        if (!active) continue;
        const scoped = this.store.record(modId)?.enabledWorkspaces;
        const snapshot = scoped === undefined ? null : [...scoped];

        for (const fn of active.workspaceEnabledChangeHandlers) {
          this.runSafe(modId, active, fn, () => fn(snapshot));
        }
      }

      this.deps.uiChanged?.();
    }

    this.deps.changed();
  }

  /** Re-reads a broken mod from disk and starts it at most once. A mod the user turned off stays off. */
  async retry(modId: string): Promise<ModsView> {
    this.scan();
    // The rescan covers every mod, so stop ones that were removed or changed; this one is started below.
    if (this.started) await this.syncAllActive(modId);

    const item = this.discovered.get(modId);
    if (!item) throw new Error(`Mod "${modId}" not found.`);

    const rec = this.store.record(modId);
    const wanted = Boolean(rec?.enabled || this.runtimeErrors.has(modId));

    if (wanted && !item.parseError && this.isApproved(item, rec)) {
      return this.setEnabled(modId, true);
    }

    this.deps.changed();

    return this.view();
  }

  async approve(modId: string, enable = true): Promise<ModsView> {
    const item = this.discovered.get(modId);
    if (!item) throw new Error(`Mod "${modId}" not found.`);
    if (item.parseError) throw new Error(item.parseError);

    this.runtimeErrors.delete(modId);
    this.store.updateRecord(modId, {
      approved: true,
      approvedPath: item.folderPath,
      approvedHash: this.modContentHash(item),
      enabled: enable,
    });

    if (this.started && enable && !this.store.paused) {
      await this.startMod(item);
    }

    this.deps.changed();

    return this.view();
  }

  setGroup(modId: string, groupId: string): ModsView {
    if (!this.discovered.has(modId))
      throw new Error(`Mod "${modId}" not found.`);

    if (!this.store.groups.some(g => g.id === groupId)) {
      throw new Error('Mod group not found.');
    }

    this.store.updateRecord(modId, {groupId});
    this.deps.changed();

    return this.view();
  }

  async setSecrets(
    modId: string,
    secrets: Record<string, string>,
  ): Promise<ModsView> {
    const item = this.discovered.get(modId);
    if (!item) throw new Error(`Mod "${modId}" not found.`);

    this.store.setSecrets(modId, secrets);

    // Restart an active mod so it picks up updated secrets cleanly — but re-check approval hash first for workspace mods.
    if (this.started && this.active.has(modId) && !this.store.paused) {
      await this.stopMod(modId);
      const rec = this.store.record(modId);

      if (this.isApproved(item, rec)) {
        this.runtimeErrors.delete(modId);
        await this.startMod(item);
      }
    }

    this.deps.changed();

    return this.view();
  }

  setSettings(
    modId: string,
    values: Record<string, ModSettingValue | null>,
    workspaceId?: string,
  ): ModsView {
    const item = this.discovered.get(modId);
    if (!item) throw new Error(`Mod "${modId}" not found.`);

    const cleanWorkspaceId =
      workspaceId !== undefined
        ? modUiId(workspaceId.trim(), 'workspaceId', 120)
        : undefined;

    const specs = item.manifest.settings ?? [];
    const byKey = new Map(specs.map(spec => [spec.key, spec]));
    const validated: Record<string, ModSettingValue | null> = {};
    const changed: Record<string, ModSettingValue | undefined> = {};

    for (const [key, raw] of Object.entries(values)) {
      const spec = byKey.get(key);

      if (!spec) {
        throw new Error(`Mod "${modId}" has no setting "${key}".`);
      }

      if (raw === null) {
        validated[key] = null;
        changed[key] =
          cleanWorkspaceId && this.store.hasSetting(modId, key)
            ? this.store.getSetting(modId, key)
            : spec.default;
      } else {
        const clean = validateSettingValue(spec, raw);
        validated[key] = clean;
        changed[key] = clean;
      }
    }

    if (Object.keys(validated).length > 0) {
      if (cleanWorkspaceId) {
        this.store.setWorkspaceSettings(modId, cleanWorkspaceId, validated);
      } else {
        this.store.setSettings(modId, validated);
      }

      const active = this.active.get(modId);

      if (active && !this.store.paused) {
        const snapshot = {...changed};

        for (const fn of active.settingChangeHandlers) {
          this.runSafe(modId, active, fn, () => fn(snapshot, cleanWorkspaceId));
        }
      }

      this.deps.changed();
    }

    return this.view();
  }

  /** Delivers the user's response to an interactive mod prompt (confirm, pick, or prompt). */
  respondPrompt(input: ModPromptResponseInput): void {
    const entry = this.pendingPrompts.get(input.requestId);
    if (!entry) return;
    this.pendingPrompts.delete(input.requestId);
    clearTimeout(entry.timer);
    entry.resolve(input);
  }

  /** Subscribes to changes in mod-registered agent tools or thread prompt hooks. */
  onToolsChanged(fn: () => void): () => void {
    this.toolChangeListeners.add(fn);

    return () => {
      this.toolChangeListeners.delete(fn);
    };
  }

  private pushTools(): void {
    for (const fn of this.toolChangeListeners) {
      try {
        fn();
      } catch (err) {
        console.warn('[mods] tool change listener threw:', err);
      }
    }
  }

  /** Lists all trigger events currently registered by active mods for bots to discover. */
  listTriggerEvents(scope?: {
    workspaceId?: string;
    bot?: Pick<Bot, 'workspaceId' | 'workspaces'>;
  }): BotModTriggerEvent[] {
    if (this.store.paused) return [];
    const events: BotModTriggerEvent[] = [];

    for (const [modId, active] of this.active) {
      if (active.triggerEvents.size === 0) continue;
      if (scope?.bot && !this.isEnabledForBot(modId, scope.bot)) continue;

      if (
        !scope?.bot &&
        scope?.workspaceId !== undefined &&
        !this.isEnabledForWorkspace(modId, scope.workspaceId)
      ) {
        continue;
      }

      const item = this.discovered.get(modId);
      const modName = item?.manifest.name ?? modId;

      for (const spec of active.triggerEvents.values()) {
        events.push({
          modId,
          modName,
          event: spec.id,
          label: spec.label,
          ...(spec.description ? {description: spec.description} : {}),
          ...(spec.fields?.length ? {fields: spec.fields} : {}),
          ...(spec.example ? {example: spec.example} : {}),
        });
      }
    }

    events.sort(
      (a, b) =>
        a.modName.localeCompare(b.modName) || a.label.localeCompare(b.label),
    );

    return events;
  }

  /** Resolves display metadata for a mod trigger event (used by `describeTrigger`). */
  resolveTriggerDisplay(
    modId: string,
    eventId: string,
  ):
    | {
        modName?: string;
        eventLabel?: string;
        fields?: NonNullable<ModTriggerEventSpec['fields']>;
      }
    | undefined {
    const item = this.discovered.get(modId);
    const active = this.active.get(modId);
    const spec = active?.triggerEvents.get(eventId);
    if (!item && !spec) return undefined;

    return {
      ...(item ? {modName: item.manifest.name} : {}),
      ...(spec ? {eventLabel: spec.label} : {}),
      ...(spec?.fields ? {fields: spec.fields} : {}),
    };
  }

  /** Returns a short status string for a mod-sourced bot trigger when it cannot currently fire. */
  describeModTriggerHealth(
    modId: string,
    eventId: string,
    bot?: Pick<Bot, 'workspaceId' | 'workspaces'>,
  ): string | undefined {
    const item = this.discovered.get(modId);
    if (!item) return 'Mod not installed';
    if (this.store.paused) return 'Mods paused';
    const rec = this.store.record(modId);
    if (!this.isApproved(item, rec)) return 'Mod needs approval';
    if (!rec?.enabled) return 'Mod disabled';
    const active = this.active.get(modId);
    if (!active)
      return item.parseError || this.runtimeErrors.has(modId)
        ? 'Mod error'
        : 'Mod stopped';
    if (bot && !this.isEnabledForBot(modId, bot))
      return 'Mod disabled in workspace';
    if (!active.triggerEvents.has(eventId)) return 'Event unavailable';

    return undefined;
  }

  /** Annotates `health` on mod-sourced triggers for bot views. */
  describeTriggers(
    bots: readonly Pick<Bot, 'workspaceId' | 'workspaces' | 'triggers'>[],
  ): void {
    for (const bot of bots) {
      for (const trigger of bot.triggers ?? []) {
        if (trigger.when.source !== 'mod') continue;

        if (!trigger.enabled) {
          delete trigger.health;
          continue;
        }

        const health = this.describeModTriggerHealth(
          trigger.when.modId,
          trigger.when.event,
          bot,
        );

        if (health) trigger.health = health;
        else delete trigger.health;
      }
    }
  }

  /** Returns deferred ToolNamespaces for all active mods that registered agent tools. */
  toolNamespaces(context: {
    threadId: string;
    workspaceId?: string;
    /** @deprecated Use workspaceId */
    projectId?: string;
    isBot: boolean;
  }): ToolNamespace[] {
    if (this.store.paused) return [];

    const workspaceId = context.workspaceId ?? context.projectId ?? '';
    const namespaces: ToolNamespace[] = [];

    for (const [modId, active] of this.active) {
      if (active.tools.size === 0) continue;
      if (!this.isEnabledForWorkspace(modId, workspaceId)) continue;
      const item = this.discovered.get(modId);
      const modName = item?.manifest.name ?? modId;
      const modDesc = item?.manifest.description ?? '';
      const tools: Tools = Object.create(null);

      for (const [toolName, def] of active.tools) {
        const schema = (def.inputSchema ?? {
          type: 'object',
          properties: {},
        }) as JSONSchema7;

        const readOnly = Boolean(def.readOnly);

        const tool: Tool = {
          spec: {
            description: readOnly
              ? `${def.description}\n(Read-only mod tool from "${modName}".)`
              : `${def.description}\n(Mod tool from "${modName}".)`,
            inputSchema: jsonSchema(schema),
            jsonSchema: schema,
            parse: input =>
              input && typeof input === 'object' && !Array.isArray(input)
                ? {ok: true, input}
                : {ok: false, error: 'Expected an object.'},
          },
          policy: {
            readOnly,
            concurrent: readOnly,
            approval: async (input, {policy, parentPolicy}) => {
              const action = {
                kind: 'mcp' as const,
                server: `mod:${modId}`,
                tool: toolName,
                input,
                summary: `${modName}: ${toolName}`,
              };

              if (readOnly) {
                return {
                  decision: 'allow',
                  readOnly: true,
                  action,
                };
              }

              if (parentPolicy === 'read-only' || policy === 'read-only') {
                return {
                  decision: 'deny',
                  readOnly: false,
                  action,
                  refusal: `The "read-only" policy does not allow running mod tool "${modName}/${toolName}".`,
                };
              }

              if (policy === 'yolo') {
                return {
                  decision: 'allow',
                  readOnly: false,
                  action,
                };
              }

              return {
                decision: 'ask',
                readOnly: false,
                action,
              };
            },
          },
          run: async (input, coreRunCtx) => {
            if (this.active.get(modId) !== active) {
              return fail(`Mod "${modId}" is no longer active.`);
            }

            if (!this.isEnabledForWorkspace(modId, workspaceId)) {
              return fail(`Mod "${modId}" is not enabled in this workspace.`);
            }

            const ms = this.deps.timeouts?.actionMs ?? ACTION_TIMEOUT_MS;
            const controller = new AbortController();
            const onAbort = () => controller.abort(coreRunCtx.signal.reason);

            if (coreRunCtx.signal.aborted) {
              return fail('Tool call cancelled.');
            }

            coreRunCtx.signal.addEventListener('abort', onAbort, {once: true});

            let end = () => {};

            const stopped = new Promise<never>((_, reject) => {
              end = () =>
                reject(
                  new ModStoppedError(
                    `${modName} stopped before this finished.`,
                  ),
                );
            });

            active.running.add(end);

            try {
              const rawResult = await withTimeout(
                Promise.race([
                  Promise.resolve().then(() =>
                    def.run(input as Record<string, unknown>, {
                      threadId: context.threadId,
                      workspaceId,
                      projectId: workspaceId,
                      workspaceDirs: this.deps.workspaceDirs(context.threadId),
                      isBot: context.isBot,
                      signal: controller.signal,
                    }),
                  ),
                  stopped,
                ]),
                ms,
                `tool:${toolName}`,
                `${modName} tool "${toolName}" timed out after ${ms / 1000} seconds.`,
              );

              this.recordSuccess(modId, active, `tool:${toolName}`);

              const text =
                typeof rawResult === 'string'
                  ? rawResult
                  : rawResult === undefined
                    ? 'ok'
                    : (JSON.stringify(rawResult, null, 2) ?? 'ok');

              const clipped =
                text.length > MAX_TOOL_OUTPUT_CHARS
                  ? `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n… (truncated)`
                  : text;

              return ok(clipped, `${modName}: ${toolName}`);
            } catch (err) {
              if (
                !(err instanceof ModTimeoutError) &&
                !(err instanceof ModStoppedError)
              ) {
                this.recordRuntimeError(modId, active, err, `tool:${toolName}`);
              }

              return fail(errorMessage(err));
            } finally {
              controller.abort();
              coreRunCtx.signal.removeEventListener('abort', onAbort);
              active.running.delete(end);
            }
          },
        };

        tools[toolName] = tool;
      }

      namespaces.push({
        name: `mod:${modId}`,
        summary: modDesc
          ? `Mod "${modName}": ${modDesc}`
          : `Tools provided by the "${modName}" mod`,
        tools,
        displayName: name => `${modName} › ${name}`,
      });
    }

    return namespaces;
  }

  /** Collects dynamic prompt additions from active mods for a thread's system context. */
  threadPromptAdditions(
    context: Omit<ModThreadPromptContext, 'workspaceId'> & {
      workspaceId?: string;
    },
  ): string[] {
    if (this.store.paused) return [];

    const workspaceId = context.workspaceId ?? context.projectId ?? '';

    const sections: string[] = [];

    for (const [modId, active] of this.active) {
      if (!this.isEnabledForWorkspace(modId, workspaceId)) continue;
      const modName = this.discovered.get(modId)?.manifest.name ?? modId;

      // Inject per-thread guidance ONLY for host-tracked threads created via ctx.threads.create()
      // and only while the mod still holds the threads.create permission.
      const modPerms = new Set(
        this.discovered.get(modId)?.manifest.permissions ?? [],
      );

      const owned = modPerms.has('threads.create')
        ? this.store.getOwnedThreads(modId)[context.threadId]
        : undefined;

      if (owned) {
        const parts: string[] = [];
        if (owned.systemPrompt?.trim()) parts.push(owned.systemPrompt.trim());

        if (owned.mcpServers?.length) {
          parts.push(
            `Prefer these connected MCP servers for this thread: ${owned.mcpServers.join(', ')}.`,
          );
        }

        if (parts.length > 0) {
          const text = parts.join('\n');
          sections.push(
            `[${modName}]\n${text.length > MAX_THREAD_PROMPT_CHARS ? `${text.slice(0, MAX_THREAD_PROMPT_CHARS)}…` : text}`,
          );
        }
      }

      if (active.threadPromptExtenders.size === 0) continue;

      const promptCtx: ModThreadPromptContext = {
        ...context,
        workspaceId,
        projectId: workspaceId,
      };

      for (const fn of active.threadPromptExtenders) {
        try {
          const result = fn(promptCtx);

          if (!result || typeof result !== 'string') {
            this.recordSuccess(modId, active, fn);
            continue;
          }

          const trimmed = result.trim();

          if (trimmed) {
            const bounded =
              trimmed.length > MAX_THREAD_PROMPT_CHARS
                ? `${trimmed.slice(0, MAX_THREAD_PROMPT_CHARS)}…`
                : trimmed;

            sections.push(`[${modName}]\n${bounded}`);
          }

          this.recordSuccess(modId, active, fn);
        } catch (err) {
          this.recordRuntimeError(modId, active, err, fn);
        }
      }
    }

    return sections;
  }

  /** Packs the requested discovered mods into a .werkmod archive (never includes secrets or runtime storage). */
  exportBundle(
    modIds: readonly string[],
    includeSettings = false,
  ): {bytes: Uint8Array; defaultFileName: string; count: number} {
    const uniqueIds = [...new Set(modIds)];
    const groupById = new Map(this.store.groups.map(g => [g.id, g.name]));
    const entries: Array<{
      id: string;
      folderPath: string;
      groupName: string;
      settings?: Record<string, ModSettingValue>;
    }> = [];

    for (const id of uniqueIds) {
      const item = this.discovered.get(id);
      if (!item) throw new Error(`Mod "${id}" not found.`);

      if (item.parseError) {
        throw new Error(
          `Mod "${item.manifest.name}" has an invalid mod.json and cannot be exported.`,
        );
      }

      const rec = this.store.record(id);
      const groupId = rec?.groupId ?? DEFAULT_GROUP_ID;
      const groupName = groupById.get(groupId) ?? 'General';

      let settings: Record<string, ModSettingValue> | undefined;

      if (includeSettings && item.manifest.settings?.length) {
        const stored = this.store.allSettings(id);
        const allowedKeys = new Set(item.manifest.settings.map(s => s.key));
        const filtered: Record<string, ModSettingValue> = {};

        for (const [k, v] of Object.entries(stored)) {
          if (allowedKeys.has(k)) filtered[k] = v;
        }

        if (Object.keys(filtered).length > 0) settings = filtered;
      }

      entries.push({
        id: item.manifest.id,
        folderPath: item.folderPath,
        groupName,
        settings,
      });
    }

    const bytes = packModBundle(entries);
    const stem =
      entries.length === 1
        ? sanitizeBundleFilename(
            this.discovered.get(entries[0]!.id)?.manifest.name ??
              entries[0]!.id,
          )
        : `mods-${entries.length}`;

    return {
      bytes,
      defaultFileName: `${stem}.${MOD_BUNDLE_EXTENSION}`,
      count: entries.length,
    };
  }

  /** Safely inspects a .werkmod archive against installed mods and MCP connections without executing any mod code. */
  inspectBundle(
    bytes: Uint8Array,
    filename: string,
  ): {bundle: ReadModBundle; preview: Omit<ModImportPreview, 'token'>} {
    const bundle = readModBundle(bytes, filename);
    const mods: ModImportPreviewItem[] = [];

    for (const entry of bundle.mods) {
      const existing = this.discovered.get(entry.id);
      let conflict: ModImportConflict | undefined;
      let newPermissions: ModPermission[] | undefined;

      if (existing) {
        if (existing.scope === 'workspace') {
          conflict = {
            kind: 'workspace-shadow',
            workspaceName: existing.workspaceName ?? 'this workspace',
          };
        } else {
          let existingFiles = new Map<string, Uint8Array>();

          try {
            existingFiles = collectModFiles(existing.folderPath);
          } catch {
            // Fall back to empty map if existing folder cannot be read.
          }

          const existingHash = hashModFiles(existingFiles);

          if (existingHash === entry.contentHash) {
            conflict = {kind: 'identical'};
          } else {
            conflict = {
              kind: 'replace',
              changedFilesCount: countChangedFiles(entry.files, existingFiles),
              totalFilesCount: entry.files.size,
            };
          }
        }

        const existingPerms = new Set(existing.manifest.permissions ?? []);
        const added = (entry.manifest.permissions ?? []).filter(
          p => !existingPerms.has(p),
        );

        if (added.length > 0) newPermissions = added;
      }

      let mcp: ModImportMcpPreflight[] | undefined;

      if (entry.manifest.mcp && Object.keys(entry.manifest.mcp).length > 0) {
        mcp = Object.entries(entry.manifest.mcp).map(([server, tools]) => {
          const info = this.deps.mcp?.server(server);
          let state: ModImportMcpState = 'not-configured';

          if (info) {
            if (
              info.state === 'connected' ||
              info.state === 'idle' ||
              info.state === 'needs-auth' ||
              info.state === 'not-configured' ||
              info.state === 'disabled' ||
              info.state === 'error'
            ) {
              state = info.state;
            } else {
              state = 'idle';
            }
          }

          const label =
            server.charAt(0).toUpperCase() + server.slice(1).replace(/-/g, ' ');

          return {server, label, tools, state};
        });
      }

      mods.push({
        id: entry.id,
        name: entry.manifest.name,
        description: entry.manifest.description,
        icon: resolveModIconFromFiles(entry.files, entry.manifest.icon),
        groupName: entry.groupName,
        permissions: entry.manifest.permissions ?? [],
        ...(newPermissions ? {newPermissions} : {}),
        ...(mcp ? {mcp} : {}),
        ...(entry.manifest.secrets?.length
          ? {secrets: entry.manifest.secrets}
          : {}),
        ...(entry.settings ? {settings: entry.settings} : {}),
        ...(conflict ? {conflict} : {}),
        files: entry.viewableFiles,
      });
    }

    return {
      bundle,
      preview: {
        filename: bundle.filename,
        exportedAt: bundle.exportedAt,
        mods,
      },
    };
  }

  /** Atomically installs selected mods from a previously inspected .werkmod bundle and refreshes the runtime. */
  async applyBundle(
    bundle: ReadModBundle,
    items: readonly {id: string; enable: boolean}[],
  ): Promise<ModApplyImportResult> {
    const byId = new Map(bundle.mods.map(m => [m.id, m]));
    mkdirSync(this.deps.userDir, {recursive: true});

    interface PlannedInstall {
      pick: {id: string; enable: boolean};
      entry: ReadModBundle['mods'][number];
      isReplace: boolean;
      targetDir: string;
      stagingDir: string;
      backupDir: string;
      movedOld: boolean;
      swapped: boolean;
    }

    const plan: PlannedInstall[] = [];
    const seenIds = new Set<string>();

    // Phase 1: Validate destinations and stage all selected mods before stopping or replacing anything.
    try {
      for (const pick of items) {
        if (seenIds.has(pick.id)) continue;
        seenIds.add(pick.id);

        const entry = byId.get(pick.id);

        if (!entry) {
          throw new Error(`Mod "${pick.id}" is not in this archive.`);
        }

        const existing = this.discovered.get(entry.id);
        const isReplace = Boolean(existing && existing.scope === 'user');
        const targetDir = isReplace
          ? existing!.folderPath
          : join(this.deps.userDir, entry.id);

        if (!isReplace && existsSync(targetDir)) {
          throw new Error(
            `Cannot install "${entry.id}" because folder "${entry.id}" already exists and belongs to another mod.`,
          );
        }

        const stagingDir = join(
          this.deps.userDir,
          `.import-${entry.id}-${randomUUID().slice(0, 8)}`,
        );

        const backupDir = join(
          this.deps.userDir,
          `.backup-${entry.id}-${randomUUID().slice(0, 8)}`,
        );

        mkdirSync(stagingDir, {recursive: true});

        for (const [relPath, fileBytes] of entry.files) {
          const dest = join(stagingDir, ...relPath.split('/'));
          mkdirSync(dirname(dest), {recursive: true});
          writeFileSync(dest, fileBytes, {flag: 'wx'});
        }

        plan.push({
          pick,
          entry,
          isReplace,
          targetDir,
          stagingDir,
          backupDir,
          movedOld: false,
          swapped: false,
        });
      }

      // Phase 2: Stop replaced/shadowed mods and swap all directories, keeping backups until all succeed.
      for (const step of plan) {
        if (this.discovered.has(step.entry.id)) {
          await this.stopMod(step.entry.id);
          this.pruneCacheForMod(step.entry.id);
        }
      }

      for (const step of plan) {
        if (existsSync(step.targetDir)) {
          renameSync(step.targetDir, step.backupDir);
          step.movedOld = true;
        }

        renameSync(step.stagingDir, step.targetDir);
        step.swapped = true;
      }
    } catch (err) {
      // Roll back every swapped directory and restore runtime state.
      for (const step of [...plan].reverse()) {
        if (step.swapped && existsSync(step.targetDir)) {
          try {
            rmSync(step.targetDir, {recursive: true, force: true});
          } catch {
            // Best-effort rollback.
          }
        }

        if (
          step.movedOld &&
          existsSync(step.backupDir) &&
          !existsSync(step.targetDir)
        ) {
          try {
            renameSync(step.backupDir, step.targetDir);
          } catch {
            // Best-effort rollback.
          }
        }

        if (existsSync(step.stagingDir)) {
          try {
            rmSync(step.stagingDir, {recursive: true, force: true});
          } catch {
            // Best-effort cleanup.
          }
        }
      }

      await this.refresh().catch(() => {});
      throw err;
    }

    // Phase 3: Save activation & settings records for all selected mods first, then best-effort clean up backups.
    const forceIds: string[] = [];
    let importedCount = 0;
    let enabledCount = 0;
    let needsSetupCount = 0;

    for (const step of plan) {
      const {entry, pick, isReplace} = step;
      const existingRec = this.store.record(entry.id);
      const groupId =
        isReplace && existingRec?.groupId
          ? existingRec.groupId
          : this.store.ensureGroup(entry.groupName);

      // Keep the mod off if a required secret is missing OR a declared MCP server is not ready/connected.
      const missingRequiredSecret = (entry.manifest.secrets ?? []).some(
        s => s.required && !this.store.hasSecret(entry.id, s.key),
      );

      const mcpNeedsSetup = Object.keys(entry.manifest.mcp ?? {}).some(
        server => {
          const info = this.deps.mcp?.server(server);

          return !info || (info.state !== 'connected' && info.state !== 'idle');
        },
      );

      const needsSetup = missingRequiredSecret || mcpNeedsSetup;
      const shouldEnable = pick.enable && !needsSetup;

      if (pick.enable && needsSetup) {
        needsSetupCount++;
      }

      this.runtimeErrors.delete(entry.id);
      this.store.updateRecord(entry.id, {
        approved: true,
        enabled: shouldEnable,
        groupId,
      });

      // Apply bundled non-secret settings without overwriting settings the user already saved.
      if (entry.settings && Object.keys(entry.settings).length > 0) {
        const toApply: Record<string, ModSettingValue> = {};

        for (const [k, v] of Object.entries(entry.settings)) {
          if (!isReplace || !this.store.hasSetting(entry.id, k)) {
            toApply[k] = v;
          }
        }

        if (Object.keys(toApply).length > 0) {
          this.store.setSettings(entry.id, toApply);
        }
      }

      forceIds.push(entry.id);
      importedCount++;
      if (shouldEnable) enabledCount++;
    }

    for (const step of plan) {
      if (step.movedOld && existsSync(step.backupDir)) {
        try {
          rmSync(step.backupDir, {recursive: true, force: true});
        } catch {
          // Best-effort cleanup: never interrupt import or skip runtime refresh if a backup file is locked.
        }
      }
    }

    const view = await this.refresh({forceIds});

    return {view, importedCount, enabledCount, needsSetupCount};
  }

  async remove(modId: string): Promise<ModsView> {
    const item = this.discovered.get(modId);
    await this.stopMod(modId);
    this.pruneCacheForMod(modId);
    this.runtimeErrors.delete(modId);
    this.store.removeMod(modId);

    if (item) {
      this.discovered.delete(modId);

      if (existsSync(item.folderPath)) {
        rmSync(item.folderPath, {recursive: true, force: true});
      }
    }

    this.deps.changed();

    return this.view();
  }

  async setPaused(paused: boolean): Promise<ModsView> {
    this.store.setPaused(paused);

    if (this.started) {
      if (paused) {
        const ids = [...this.active.keys()];
        await Promise.allSettled(ids.map(id => this.stopMod(id)));
      } else {
        await this.syncAllActive();
      }
    }

    this.deps.changed();

    return this.view();
  }

  createGroup(name: string): ModsView {
    this.store.createGroup(name);
    this.deps.changed();

    return this.view();
  }

  renameGroup(id: string, name: string): ModsView {
    this.store.renameGroup(id, name);
    this.deps.changed();

    return this.view();
  }

  deleteGroup(id: string): ModsView {
    this.store.deleteGroup(id);
    this.deps.changed();

    return this.view();
  }

  async setGroupEnabled(groupId: string, enabled: boolean): Promise<ModsView> {
    for (const item of this.discovered.values()) {
      const rec = this.store.record(item.id);
      const itemGroup = rec?.groupId ?? DEFAULT_GROUP_ID;
      if (itemGroup !== groupId) continue;

      const approved = this.isApproved(item, rec);
      if (enabled && (!approved || item.parseError)) continue;

      if (enabled) this.runtimeErrors.delete(item.id);
      this.store.updateRecord(item.id, {enabled});

      if (this.started) {
        if (enabled && !this.store.paused) {
          await this.startMod(item);
        } else {
          await this.stopMod(item.id);
        }
      }
    }

    this.deps.changed();

    return this.view();
  }

  /** Returns all UI contributions currently registered by active mods. */
  uiSnapshot(): ModUiSnapshot {
    const browserOpenModIds: string[] = [];
    const enabledWorkspaces: Record<string, string[]> = {};
    const panels: ModPanelContribution[] = [];
    const railPages: ModRailContribution[] = [];
    const artifacts: ModArtifactContribution[] = [];
    const commands: ModCommandContribution[] = [];
    const threadBadges: ModThreadBadgeContribution[] = [];
    const threadMenus: ModMenuContribution[] = [];
    const workspaceMenus: ModMenuContribution[] = [];
    const sourceControlMenus: ModMenuContribution[] = [];
    const statusPills: ModStatusPillContribution[] = [];
    const composerBanners: ModComposerBannerContribution[] = [];

    // By id rather than by when each started, so nothing moves around when one restarts.
    const mods = [...this.active].sort(([a], [b]) => (a < b ? -1 : 1));

    for (const [modId, active] of mods) {
      if (active.canOpenBrowserTab) browserOpenModIds.push(modId);
      const scopedWorkspaces = this.store.record(modId)?.enabledWorkspaces;

      if (scopedWorkspaces !== undefined) {
        enabledWorkspaces[modId] = [...scopedWorkspaces];
      }

      const discoveredMod = this.discovered.get(modId);
      const modName = discoveredMod?.manifest.name ?? modId;
      const folderPath = discoveredMod?.folderPath;

      for (const panel of active.panels.values()) {
        panels.push({
          id: panel.id,
          modId,
          modName,
          title: panel.title,
          icon: resolveModIcon(folderPath, panel.icon),
          badge: panel.badge,
          order: panel.order,
          mode: panel.render ? 'view' : 'html',
          when: panel.when ?? 'always',
          surfaces: panel.surfaces,
          ...(panel.railPage ? {railPage: panel.railPage} : {}),
          version: active.version,
        });
      }

      for (const page of active.railPages.values()) {
        const dynamicNav = active.railSidebars.get(page.id);
        let leftSidebar: ModRailSidebar | undefined;

        if (dynamicNav) {
          leftSidebar = {
            mode: 'nav',
            nav: resolveModRailNavIcons(folderPath, dynamicNav),
          };
        } else if (page.leftSidebar) {
          leftSidebar =
            page.leftSidebar.mode === 'nav'
              ? {
                  mode: 'nav',
                  nav: resolveModRailNavIcons(folderPath, page.leftSidebar.nav),
                }
              : {
                  mode: page.leftSidebar.render ? 'view' : 'html',
                  ...(page.leftSidebar.title
                    ? {title: page.leftSidebar.title}
                    : {}),
                };
        }

        const headerActions = resolveModHeaderActionIcons(
          folderPath,
          active.railHeaderActions.get(page.id) ?? page.headerActions,
        );

        const rawActiveThread = active.railThreads.get(page.id);
        const activeThread =
          rawActiveThread &&
          (!this.deps.hasThread ||
            this.deps.hasThread(rawActiveThread.threadId))
            ? rawActiveThread
            : undefined;

        railPages.push({
          id: page.id,
          modId,
          modName,
          title: page.title,
          icon: resolveModIcon(folderPath, page.icon),
          badge: page.badge,
          order: page.order,
          mode: page.render ? 'view' : 'html',
          ...(leftSidebar ? {leftSidebar} : {}),
          ...(headerActions?.length ? {headerActions} : {}),
          ...(activeThread ? {activeThread} : {}),
          version: active.version,
        });
      }

      for (const artifact of active.artifacts.values()) {
        artifacts.push({
          id: artifact.id,
          modId,
          modName,
          title: artifact.title,
          description: artifact.description,
          icon: resolveModIcon(folderPath, artifact.icon),
          order: artifact.order,
          mode: artifact.render ? 'view' : 'html',
          when: artifact.when ?? 'always',
          version: active.version,
        });
      }

      for (const cmd of active.commands.values()) {
        commands.push({
          id: cmd.id,
          modId,
          modName,
          title: cmd.title,
          subtitle: cmd.subtitle,
          icon: resolveModIcon(folderPath, cmd.icon),
          group: cmd.group,
        });
      }

      for (const [threadId, byId] of active.threadBadges) {
        const threadWorkspaceId = this.deps.threadMeta?.(threadId)?.workspaceId;
        if (!this.isEnabledForWorkspace(modId, threadWorkspaceId)) continue;

        for (const [badgeId, badge] of byId) {
          threadBadges.push({
            id: badgeId,
            modId,
            threadId,
            label: badge.label,
            icon: resolveModIcon(folderPath, badge.icon),
            tone: badge.tone ?? 'neutral',
            tooltip: badge.tooltip,
          });
        }
      }

      for (const [from, to] of [
        [active.threadMenus, threadMenus],
        [active.workspaceMenus, workspaceMenus],
        [active.sourceControlMenus, sourceControlMenus],
      ] as const) {
        for (const menu of from.values()) {
          to.push({
            id: menu.id,
            modId,
            modName,
            label: menu.label,
            icon: resolveModIcon(folderPath, menu.icon),
          });
        }
      }

      for (const [pillId, pill] of active.statusPills) {
        if (
          pill.workspaceId &&
          !this.isEnabledForWorkspace(modId, pill.workspaceId)
        ) {
          continue;
        }

        statusPills.push({
          id: pillId,
          modId,
          modName,
          slot: pill.slot,
          label: pill.label,
          detail: pill.detail,
          icon: resolveModIcon(folderPath, pill.icon),
          tone: pill.tone ?? 'neutral',
          ...(pill.workspaceId ? {workspaceId: pill.workspaceId} : {}),
          rpcMethod: pill.rpcMethod,
          rpcPayload: pill.rpcPayload,
        });
      }

      for (const [bannerId, banner] of active.composerBanners) {
        if (
          banner.workspaceId &&
          !this.isEnabledForWorkspace(modId, banner.workspaceId)
        ) {
          continue;
        }

        if (banner.threadId) {
          const threadWs = this.deps.threadMeta?.(banner.threadId)?.workspaceId;

          if (threadWs && !this.isEnabledForWorkspace(modId, threadWs)) {
            continue;
          }
        }

        composerBanners.push({
          ...banner,
          icon: resolveModIcon(folderPath, banner.icon),
          id: bannerId,
          modId,
          modName,
          tone: banner.tone ?? 'neutral',
        });
      }
    }

    const byOrder = (
      a: {order?: number; title: string},
      b: {order?: number; title: string},
    ) => (a.order ?? 100) - (b.order ?? 100) || a.title.localeCompare(b.title);

    panels.sort(byOrder);
    railPages.sort(byOrder);
    commands.sort((a, b) => a.title.localeCompare(b.title));

    for (const menu of [threadMenus, workspaceMenus, sourceControlMenus]) {
      menu.sort((a, b) => a.label.localeCompare(b.label));
    }

    return {
      browserOpenModIds,
      ...(Object.keys(enabledWorkspaces).length > 0 ? {enabledWorkspaces} : {}),
      panels,
      railPages,
      artifacts,
      commands,
      threadBadges,
      threadMenus,
      workspaceMenus,
      sourceControlMenus,
      statusPills,
      composerBanners,
    };
  }

  /** Renders a mod's registered panel or rail page. Pass `diagnostic: true` to skip mutating live failure counters or pinned staging keys. */
  async renderUi(
    input: ModUiRenderInput,
    opts?: {diagnostic?: boolean; htmlTransform?: (html: string) => string},
  ): Promise<ModUiRenderResult> {
    const active = this.active.get(input.modId);
    const item = this.discovered.get(input.modId);

    if (!active || !item) {
      throw new Error(`Mod "${input.modId}" is not active.`);
    }

    if (!opts?.diagnostic) {
      const rawCtx = input.context ?? {};
      const resolvedWorkspaceId = rawCtx.workspaceId ?? rawCtx.projectId;

      if (!this.isEnabledForWorkspace(input.modId, resolvedWorkspaceId)) {
        throw new Error(
          `Mod "${input.modId}" is not enabled in this workspace.`,
        );
      }
    }

    let def: ModPanelDef | ModRailPageDef | ModArtifactDef | undefined;

    if (input.kind === 'panel') {
      def = active.panels.get(input.slotId);
    } else if (input.kind === 'rail') {
      def = active.railPages.get(input.slotId);
    } else if (input.kind === 'artifact') {
      def = active.artifacts.get(input.slotId);
    } else if (input.kind === 'rail-sidebar') {
      const page = active.railPages.get(input.slotId);
      const sb = page?.leftSidebar;

      if (sb && sb.mode !== 'nav') {
        def = {
          id: page.id,
          title: sb.title ?? page.title,
          render: sb.render,
          renderHtml: sb.renderHtml,
          htmlFile: sb.htmlFile,
        };
      }
    }

    if (!def) {
      throw new Error(
        `Mod "${input.modId}" has no ${input.kind} "${input.slotId}".`,
      );
    }

    const key = `${input.kind}:${input.slotId}`;
    const diagnostic = Boolean(opts?.diagnostic);

    try {
      const ms = this.deps.timeouts?.renderMs ?? RENDER_TIMEOUT_MS;
      const result = await withTimeout(
        this.renderSlot(
          input,
          item,
          def,
          active.canOpenBrowserTab,
          diagnostic,
          opts?.htmlTransform,
        ),
        ms,
        key,
        `${item.manifest.name} didn't answer within ${ms / 1000} seconds.`,
      );

      if (!diagnostic) this.recordSuccess(input.modId, active, key);

      return result;
    } catch (err) {
      if (!diagnostic) this.recordRuntimeError(input.modId, active, err, key);
      throw err;
    }
  }

  private async renderSlot(
    input: ModUiRenderInput,
    item: DiscoveredMod,
    def: ModPanelDef | ModRailPageDef | ModArtifactDef,
    canOpenBrowserTab: boolean,
    diagnostic = false,
    htmlTransform?: (html: string) => string,
  ): Promise<ModUiRenderResult> {
    const context: ModRenderContext = normalizeModRenderContext(input.context);

    let hostExclude: string[] | undefined;

    if (item.manifest.host) {
      try {
        hostExclude = [safeResolveEntry(item.folderPath, item.manifest.host)];
      } catch {
        // Ignore invalid host path here.
      }
    }

    if (def.render) {
      const out = (await def.render(context)) as
        | ShowViewInput
        | {kind: 'view'; view: ShowViewInput}
        | {kind: 'html'; html: string};

      if (out && typeof out === 'object' && 'kind' in out) {
        if (out.kind === 'html') {
          if (typeof out.html !== 'string') {
            throw new Error(
              `Mod "${input.modId}" ${input.kind} "${input.slotId}" returned an HTML result without a string html field.`,
            );
          }

          const baseWrapped = wrapModSlotHtml(
            out.html,
            context,
            canOpenBrowserTab,
          );

          const wrapped = htmlTransform
            ? htmlTransform(baseWrapped)
            : baseWrapped;

          const pinKey = diagnostic
            ? undefined
            : `mod:${input.modId}:${input.kind}:${input.slotId}:${context.workspaceId ?? ''}:${input.context?.threadId ?? ''}`;

          return {
            kind: 'html',
            html: wrapped,
            url: this.deps.stageHtml?.(wrapped, {
              assetsDir: item.folderPath,
              assetsRoot: item.folderPath,
              exclude: hostExclude,
              pinKey,
            }),
          };
        }

        if (
          !out.view ||
          typeof out.view !== 'object' ||
          !('spec' in out.view)
        ) {
          throw new Error(
            `Mod "${input.modId}" ${input.kind} "${input.slotId}" returned a view result without a valid view.spec.`,
          );
        }

        return {kind: 'view', view: out.view};
      }

      if (!out || typeof out !== 'object' || !('spec' in out)) {
        throw new Error(
          `Mod "${input.modId}" ${input.kind} "${input.slotId}" returned an invalid render result.`,
        );
      }

      return {kind: 'view', view: out};
    }

    if (def.renderHtml) {
      const raw = await def.renderHtml(context);

      if (typeof raw !== 'string') {
        throw new Error(
          `Mod "${input.modId}" ${input.kind} "${input.slotId}" renderHtml did not return a string.`,
        );
      }

      const baseWrapped = wrapModSlotHtml(raw, context, canOpenBrowserTab);
      const wrapped = htmlTransform ? htmlTransform(baseWrapped) : baseWrapped;

      const pinKey = diagnostic
        ? undefined
        : `mod:${input.modId}:${input.kind}:${input.slotId}:${context.workspaceId ?? ''}:${input.context?.threadId ?? ''}`;

      return {
        kind: 'html',
        html: wrapped,
        url: this.deps.stageHtml?.(wrapped, {
          assetsDir: item.folderPath,
          assetsRoot: item.folderPath,
          exclude: hostExclude,
          pinKey,
        }),
      };
    }

    if (def.htmlFile) {
      const full = safeResolveEntry(item.folderPath, def.htmlFile);

      if (!existsSync(full)) {
        throw new Error(`HTML file "${def.htmlFile}" was not found.`);
      }

      const raw = readFileSync(full, 'utf8');
      const baseWrapped = wrapModSlotHtml(raw, context, canOpenBrowserTab);
      const wrapped = htmlTransform ? htmlTransform(baseWrapped) : baseWrapped;

      const pinKey = diagnostic
        ? undefined
        : `mod:${input.modId}:${input.kind}:${input.slotId}:${context.workspaceId ?? ''}:${input.context?.threadId ?? ''}`;

      return {
        kind: 'html',
        html: wrapped,
        url: this.deps.stageHtml?.(wrapped, {
          assetsDir: dirname(full),
          assetsRoot: item.folderPath,
          exclude: hostExclude,
          pinKey,
        }),
      };
    }

    throw new Error(
      `Mod "${input.modId}" ${input.kind} "${input.slotId}" defines neither render, renderHtml, nor htmlFile.`,
    );
  }

  /** Runs a mod's command or menu item. */
  async runUiAction(input: ModUiActionInput): Promise<unknown> {
    const active = this.active.get(input.modId);

    if (!active) {
      throw new Error(`Mod "${input.modId}" is not active.`);
    }

    const context: ModRenderContext = normalizeModRenderContext(input.context);

    if (!this.isEnabledForWorkspace(input.modId, context.workspaceId)) {
      throw new Error(`Mod "${input.modId}" is not enabled in this workspace.`);
    }

    const target = {
      command: active.commands,
      'thread-menu': active.threadMenus,
      'workspace-menu': active.workspaceMenus,
      'source-control-menu': active.sourceControlMenus,
    }[input.kind].get(input.itemId);

    if (!target) {
      throw new Error(
        `Mod "${input.modId}" has no ${input.kind} "${input.itemId}".`,
      );
    }

    return this.answer(
      input.modId,
      active,
      `${input.kind}:${input.itemId}`,
      () => target.run(context),
    );
  }

  /** Runs something the user or an agent asked a mod for, without waiting on it forever. */
  private async answer(
    modId: string,
    active: ActiveMod,
    key: string,
    run: () => unknown,
  ): Promise<unknown> {
    const name = this.discovered.get(modId)?.manifest.name ?? modId;
    const ms = this.deps.timeouts?.actionMs ?? ACTION_TIMEOUT_MS;

    let end = () => {};

    const stopped = new Promise<never>((_, reject) => {
      end = () =>
        reject(new ModStoppedError(`${name} stopped before this finished.`));
    });

    active.running.add(end);
    active.handling += 1;

    try {
      const result = await new Promise<unknown>(
        (resolvePromise, rejectPromise) => {
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          let remainingMs = ms;
          let startedAt = Date.now();
          let pauseDepth = 0;

          const arm = () => {
            if (settled || pauseDepth > 0) return;
            startedAt = Date.now();
            timer = setTimeout(
              () => {
                if (settled || pauseDepth > 0) return;
                settled = true;
                rejectPromise(
                  new ModTimeoutError(
                    `${name} didn't answer within ${ms / 1000} seconds. It may still be running.`,
                  ),
                );
              },
              Math.max(1, remainingMs),
            );

            timer.unref?.();
          };

          const actionTimer = {
            pause: () => {
              if (settled) return;

              if (pauseDepth === 0) {
                if (timer) {
                  clearTimeout(timer);
                  timer = undefined;
                }

                remainingMs = Math.max(
                  1,
                  remainingMs - Math.max(0, Date.now() - startedAt),
                );
              }

              pauseDepth += 1;
            },
            resume: () => {
              if (pauseDepth <= 0) return;
              pauseDepth -= 1;

              if (pauseDepth === 0 && !settled) {
                arm();
              }
            },
          };

          arm();

          const work = Promise.race([
            this.actionTimerStorage.run(actionTimer, () =>
              (async () => run())(),
            ),
            stopped,
          ]);

          work.then(
            val => {
              if (settled) return;
              settled = true;
              if (timer) clearTimeout(timer);
              resolvePromise(val);
            },
            err => {
              if (settled) return;
              settled = true;
              if (timer) clearTimeout(timer);
              rejectPromise(err);
            },
          );
        },
      );

      this.recordSuccess(modId, active, key);

      return result;
    } catch (err) {
      // A slow action isn't a broken one: counting it could turn a mod off in the middle of its work.
      if (
        !(err instanceof ModTimeoutError) &&
        !(err instanceof ModStoppedError)
      ) {
        this.recordRuntimeError(modId, active, err, key);
      }

      throw err;
    } finally {
      active.handling -= 1;
      active.running.delete(end);
    }
  }

  async callRpc(
    modId: string,
    method: string,
    payload: unknown,
    workspaceId?: string,
  ): Promise<unknown> {
    const active = this.active.get(modId);
    if (!active) throw new Error(`Mod "${modId}" is not active.`);

    if (
      workspaceId !== undefined &&
      !this.isEnabledForWorkspace(modId, workspaceId)
    ) {
      throw new Error(`Mod "${modId}" is not enabled in this workspace.`);
    }

    const handler = active.rpcHandlers.get(method);

    if (!handler) {
      throw new Error(`Mod "${modId}" has no RPC method "${method}".`);
    }

    return this.answer(modId, active, `rpc:${method}`, () => handler(payload));
  }

  /** Forwards a live thread CoreEvent to every active mod subscribed to `onThreadEvent`. */
  onThreadEvent(threadId: string, event: CoreEvent): void {
    if (this.store.paused) return;

    const workspaceId = this.deps.threadMeta?.(threadId)?.workspaceId;

    for (const [modId, active] of this.active) {
      if (!this.isEnabledForWorkspace(modId, workspaceId)) continue;

      for (const fn of active.threadEventHandlers) {
        this.runSafe(modId, active, fn, () => fn(threadId, event));
      }
    }
  }

  /** Notifies active mods when a thread's turn finishes. */
  onTurnFinished(threadId: string): void {
    if (this.store.paused) return;

    const workspaceId = this.deps.threadMeta?.(threadId)?.workspaceId;

    for (const [modId, active] of this.active) {
      if (!this.isEnabledForWorkspace(modId, workspaceId)) continue;

      for (const fn of active.turnFinishedHandlers) {
        this.runSafe(modId, active, fn, () => fn(threadId));
      }
    }
  }

  /** Notifies active mods when a bot is created, updated, removed, or delegates work. */
  onBotEvent(event: BotModEvent): void {
    if (this.store.paused) return;

    const workspaceId =
      event.type === 'created' || event.type === 'updated'
        ? (event.bot.workspaceId ?? event.bot.projectId)
        : event.type === 'removed'
          ? (event.workspaceId ?? event.projectId)
          : event.type === 'bot-delegated'
            ? (this.deps.getBot(event.toBotId)?.workspaceId ??
              this.deps.getBot(event.toBotId)?.projectId ??
              this.deps.getBot(event.fromBotId)?.workspaceId ??
              this.deps.getBot(event.fromBotId)?.projectId)
            : event.type === 'thread-delegated'
              ? this.deps.threadMeta?.(event.threadId)?.workspaceId
              : undefined;

    for (const [modId, active] of this.active) {
      if (!this.isEnabledForWorkspace(modId, workspaceId)) {
        continue;
      }

      for (const fn of active.botEventHandlers) {
        this.runSafe(modId, active, fn, () => fn(event));
      }
    }
  }

  /** Notifies active mods when any MCP server's connection or sign-in status changes. */
  onMcpChanged(): void {
    // Refresh Settings → Mods when any discovered mod declares portable mcpSlots so bindings stay live.
    for (const item of this.discovered.values()) {
      if (item.manifest.mcpSlots?.length) {
        this.deps.changed();
        break;
      }
    }

    if (this.store.paused) return;

    for (const [modId, active] of this.active) {
      for (const fn of active.mcpChangeHandlers) {
        this.runSafe(modId, active, fn, () => fn());
      }
    }
  }

  /** Notifies active mods subscribed via `ctx.tasks.onChange`. */
  notifyTasksChanged(): void {
    if (this.store.paused) return;

    for (const [modId, active] of this.active) {
      for (const fn of active.taskChangeHandlers) {
        this.runSafe(modId, active, fn, () => fn());
      }
    }
  }

  /**
   * Collects prompt additions from active mods for a bot's system context, plus whether any mod
   * gives this bot an external messaging channel (so Loop drops the "only in this app" limit).
   */
  botPromptAdditions(bot: ModBotInfo): {
    sections: string[];
    hasExternalChannel: boolean;
  } {
    if (this.store.paused) {
      return {sections: [], hasExternalChannel: false};
    }

    const sections: string[] = [];
    let hasExternalChannel = false;

    for (const [modId, active] of this.active) {
      if (!this.isEnabledForWorkspace(modId, bot.workspaceId ?? bot.projectId))
        continue;

      for (const fn of active.botPromptExtenders) {
        try {
          const result = fn(bot);

          if (!result) {
            this.recordSuccess(modId, active, fn);
            continue;
          }

          if (typeof result === 'string') {
            if (result.trim()) sections.push(result.trim());
          } else {
            if (result.text.trim()) sections.push(result.text.trim());
            if (result.externalChannel) hasExternalChannel = true;
          }

          this.recordSuccess(modId, active, fn);
        } catch (err) {
          this.recordRuntimeError(modId, active, err, fn);
        }
      }
    }

    return {sections, hasExternalChannel};
  }

  private scan(): void {
    const next = new Map<string, DiscoveredMod>();

    const scanRoot = (
      rootDir: string,
      scope: ModScope,
      workspace?: {id: string; name: string},
    ) => {
      if (!existsSync(rootDir)) return;

      let entries;

      try {
        entries = readdirSync(rootDir, {withFileTypes: true});
      } catch {
        return;
      }

      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;

        const folderPath = join(rootDir, entry.name);
        const manifestPath = join(folderPath, 'mod.json');
        if (!existsSync(manifestPath)) continue;

        const files = readModFiles(folderPath);

        try {
          const raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
          const parsed = ModManifest.safeParse(raw);

          if (!parsed.success) {
            const fallbackId = entry.name
              .toLowerCase()
              .replace(/[^a-z0-9-]/g, '-');

            if (!next.has(fallbackId)) {
              next.set(fallbackId, {
                id: fallbackId,
                manifest: {
                  id: fallbackId,
                  name: entry.name,
                  description: 'Invalid mod.json manifest',
                },
                scope,
                ...(workspace
                  ? {workspaceId: workspace.id, workspaceName: workspace.name}
                  : {}),
                folderPath,
                files,
                parseError: `Invalid mod.json: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
              });
            }

            continue;
          }

          const manifest = parsed.data;
          if (next.has(manifest.id)) continue;

          const groupId = manifest.group
            ? this.store.ensureGroup(manifest.group)
            : DEFAULT_GROUP_ID;

          this.store.ensureRecord(manifest.id, {
            enabled: scope === 'user',
            approved: scope === 'user',
            groupId,
          });

          next.set(manifest.id, {
            id: manifest.id,
            manifest,
            scope,
            ...(workspace
              ? {workspaceId: workspace.id, workspaceName: workspace.name}
              : {}),
            folderPath,
            files,
          });
        } catch (err) {
          const fallbackId = entry.name
            .toLowerCase()
            .replace(/[^a-z0-9-]/g, '-');

          if (!next.has(fallbackId)) {
            next.set(fallbackId, {
              id: fallbackId,
              manifest: {
                id: fallbackId,
                name: entry.name,
                description: 'Could not read mod.json',
              },
              scope,
              ...(workspace
                ? {workspaceId: workspace.id, workspaceName: workspace.name}
                : {}),
              folderPath,
              files,
              parseError: `Could not parse mod.json: ${errorMessage(err)}`,
            });
          }
        }
      }
    };

    // User mods take precedence on id collisions.
    scanRoot(this.deps.userDir, 'user');

    for (const ws of this.deps.workspaceRoots()) {
      scanRoot(join(ws.dir, '.boxy', 'mods'), 'workspace', {
        id: ws.workspaceId,
        name: ws.workspaceName,
      });

      scanRoot(join(ws.dir, '.n8n-loop', 'mods'), 'workspace', {
        id: ws.workspaceId,
        name: ws.workspaceName,
      });
    }

    this.discovered.clear();
    for (const [id, item] of next) this.discovered.set(id, item);
  }

  private modContentHash(item: DiscoveredMod): string {
    const hash = createHash('sha256');
    hash.update(item.folderPath);
    hash.update('\0');

    const walk = (dir: string, relPrefix: string, depth: number) => {
      if (depth > 8) {
        hash.update('__depth_limit__:' + relPrefix + '\0');

        return;
      }

      let entries: string[];

      try {
        entries = readdirSync(dir).sort();
      } catch {
        return;
      }

      for (const name of entries) {
        if (
          name === 'node_modules' ||
          name === '.cache' ||
          name.startsWith(MOD_CACHE_PREFIX) ||
          name.startsWith(LEGACY_MOD_CACHE_PREFIX)
        ) {
          continue;
        }

        const full = join(dir, name);
        const rel = relPrefix ? `${relPrefix}/${name}` : name;

        try {
          const st = lstatSync(full);

          if (st.isSymbolicLink()) {
            hash.update('L:' + rel + '\0');
            hash.update(readlinkSync(full));
            hash.update('\0');
          } else if (st.isDirectory()) {
            hash.update('D:' + rel + '\0');
            walk(full, rel, depth + 1);
          } else if (st.isFile()) {
            hash.update('F:' + rel + '\0');
            hash.update(readFileSync(full));
            hash.update('\0');
          }
        } catch {
          hash.update('E:' + rel + '\0');
        }
      }
    };

    walk(item.folderPath, '', 0);

    return hash.digest('hex');
  }

  private isApproved(
    item: DiscoveredMod,
    rec: ReturnType<ModStore['record']>,
  ): boolean {
    if (item.scope === 'user') return rec?.approved ?? true;

    return Boolean(
      rec?.approved &&
      rec.approvedPath === item.folderPath &&
      rec.approvedHash === this.modContentHash(item),
    );
  }

  private modFingerprint(item: DiscoveredMod): string {
    const parts = [
      item.folderPath,
      item.manifest.host ?? '',
      JSON.stringify(item.manifest),
    ];

    if (item.manifest.host) {
      try {
        const entryPath = safeResolveEntry(item.folderPath, item.manifest.host);

        if (existsSync(entryPath)) {
          const st = statSync(entryPath);
          parts.push(String(st.mtimeMs), String(st.size));
        } else {
          parts.push('missing');
        }
      } catch {
        parts.push('invalid');
      }
    }

    // Also include sibling source/JSON files so multi-file host mods reload when helper modules change.
    const seenFiles: Array<{rel: string; mtimeMs: number; size: number}> = [];

    const walk = (dir: string, depth: number) => {
      if (
        depth > MAX_FINGERPRINT_DEPTH ||
        seenFiles.length >= MAX_FINGERPRINT_FILES
      )
        return;
      let entries;

      try {
        entries = readdirSync(dir, {withFileTypes: true});
      } catch {
        return;
      }

      for (const entry of entries) {
        if (seenFiles.length >= MAX_FINGERPRINT_FILES) break;
        if (
          entry.name.startsWith('.') ||
          entry.name.toLowerCase() === 'node_modules'
        )
          continue;
        const full = join(dir, entry.name);

        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (entry.isFile()) {
          const ext = extname(entry.name).toLowerCase();
          if (!FINGERPRINT_EXTS.has(ext)) continue;

          try {
            const st = statSync(full);
            seenFiles.push({
              rel: relative(item.folderPath, full).replace(/\\/g, '/'),
              mtimeMs: st.mtimeMs,
              size: st.size,
            });
          } catch {
            // Skip unreadable files.
          }
        }
      }
    };

    walk(item.folderPath, 0);
    seenFiles.sort((a, b) => a.rel.localeCompare(b.rel));

    for (const f of seenFiles) {
      parts.push(`${f.rel}:${f.mtimeMs}:${f.size}`);
    }

    return parts.join('|');
  }

  private pruneCacheForMod(modId: string, keepFile?: string): void {
    const escaped = modId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escapedPrefixes = [MOD_CACHE_PREFIX, LEGACY_MOD_CACHE_PREFIX]
      .map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|');

    const legacyPattern = new RegExp(`^${escaped}-\\d+\\.mjs$`);
    const localPattern = new RegExp(
      `^(?:${escapedPrefixes})${escaped}-\\d+\\.mjs$`,
    );

    const targets: Array<{dir: string; pattern: RegExp}> = [
      {dir: join(this.deps.userDir, '.cache'), pattern: legacyPattern},
    ];

    const item = this.discovered.get(modId);

    if (item?.manifest.host) {
      try {
        targets.push({
          dir: dirname(safeResolveEntry(item.folderPath, item.manifest.host)),
          pattern: localPattern,
        });
      } catch {
        // Ignore invalid entrypoint during cleanup.
      }
    }

    for (const {dir, pattern} of targets) {
      if (!existsSync(dir)) continue;

      try {
        for (const entry of readdirSync(dir)) {
          if (!pattern.test(entry)) continue;
          const full = join(dir, entry);
          if (keepFile && full === keepFile) continue;

          try {
            rmSync(full, {force: true});
          } catch {
            // Best-effort cleanup.
          }
        }
      } catch {
        // Cache dir unreadable.
      }
    }
  }

  private pruneOrphanedCache(): void {
    const cacheDir = join(this.deps.userDir, '.cache');
    if (!existsSync(cacheDir)) return;

    try {
      for (const entry of readdirSync(cacheDir)) {
        const match = /^(.+)-\d+\.mjs$/.exec(entry);
        if (!match) continue;
        const id = match[1]!;
        if (this.discovered.has(id)) continue;

        try {
          rmSync(join(cacheDir, entry), {force: true});
        } catch {
          // Best-effort cleanup.
        }
      }
    } catch {
      // Cache dir unreadable.
    }
  }

  private async syncAllActive(
    skipStartId?: string,
    forceIds?: ReadonlySet<string>,
  ): Promise<void> {
    // Stop mods that were removed, disabled, unapproved, changed on disk, or explicitly force-reloaded.
    for (const [id, active] of Array.from(this.active.entries())) {
      const item = this.discovered.get(id);
      const rec = this.store.record(id);

      if (
        !item ||
        item.parseError ||
        !rec?.enabled ||
        !this.isApproved(item, rec) ||
        forceIds?.has(id) ||
        active.fingerprint !== this.modFingerprint(item)
      ) {
        await this.stopMod(id);
        this.pruneCacheForMod(id);
      }
    }

    this.pruneOrphanedCache();

    if (this.store.paused) return;

    // Start mods that should be active and aren't yet (and retry errored mods whose files changed on disk).
    for (const item of this.discovered.values()) {
      if (item.id === skipStartId) continue;
      if (item.parseError || this.active.has(item.id)) continue;
      let rec = this.store.record(item.id);
      if (!rec || !this.isApproved(item, rec)) continue;

      const errState = this.runtimeErrors.get(item.id);
      const fp = this.modFingerprint(item);

      if (errState) {
        if (errState.fingerprint === fp && !forceIds?.has(item.id)) continue;
        // Source changed on disk — clear stale error and re-enable if it was auto-disabled.
        this.runtimeErrors.delete(item.id);

        if (errState.wasAutoDisabled && !rec.enabled) {
          rec = this.store.updateRecord(item.id, {enabled: true});
        }
      }

      if (!rec.enabled) continue;
      await this.startMod(item);
    }
  }

  private async loadHostModule(
    item: DiscoveredMod,
  ): Promise<HostModDefinition> {
    const entryRel = item.manifest.host!;
    const entryPath = safeResolveEntry(item.folderPath, entryRel);

    if (!existsSync(entryPath)) {
      throw new Error(`Host entrypoint "${entryRel}" was not found.`);
    }

    const ext = extname(entryPath).toLowerCase();
    const version = ++this.loadSeq;
    let importPath = entryPath;

    let tempCacheFile: string | undefined;

    if (ext === '.ts' || ext === '.mts') {
      // Write next to the original entrypoint so relative imports (./lib.ts) resolve against the mod folder.
      const entryDir = dirname(entryPath);
      const source = readFileSync(entryPath, 'utf8');
      const stripped = nodeModule.stripTypeScriptTypes(source, {mode: 'strip'});
      importPath = join(
        entryDir,
        `${MOD_CACHE_PREFIX}${item.id}-${version}.mjs`,
      );

      writeFileSync(importPath, stripped, 'utf8');
      tempCacheFile = importPath;
      this.pruneCacheForMod(item.id, importPath);
    }

    ensureModResolveHook();
    const url = `${pathToFileURL(importPath).href}?${MOD_RELOAD_PARAM}=${version}`;
    let mod: {
      default?: HostModDefinition;
    } & HostModDefinition;

    try {
      mod = (await withTimeout(
        import(url),
        MOD_START_TIMEOUT_MS,
        `Loading mod "${item.id}"`,
      )) as {
        default?: HostModDefinition;
      } & HostModDefinition;
    } finally {
      if (tempCacheFile) {
        try {
          rmSync(tempCacheFile, {force: true});
        } catch {
          // Best-effort cleanup.
        }
      }
    }

    const def = mod.default ?? mod;

    if (
      !def ||
      (typeof def.onStart !== 'function' && typeof def.onStop !== 'function')
    ) {
      throw new Error(
        `Host entrypoint "${entryRel}" must export an object with onStart or onStop.`,
      );
    }

    return def;
  }

  private createContext(
    item: DiscoveredMod,
    active: ActiveMod,
  ): HostModContext {
    const modId = item.id;
    const perms = new Set<ModPermission>(item.manifest.permissions);

    const requirePerm = (perm: ModPermission) => {
      if (!perms.has(perm)) {
        throw new Error(
          `Mod "${modId}" requires the "${perm}" permission in mod.json.`,
        );
      }
    };

    const notifyUi = () => {
      if (!active.starting) this.pushUi();
    };

    const warn = (what: string, err: unknown) => {
      const message = `Couldn't show ${what}: ${errorMessage(err)}.`;
      if (active.warnings.get(what) === message) return;
      if (active.warnings.size >= MAX_WARNINGS) return;
      active.warnings.set(what, message);
      console.warn(`[mod:${modId}] ${message}`);
      if (!active.starting) this.deps.changed();
    };

    // Shows one item, or leaves just that item out when it isn't usable. An older one with its id goes too,
    // so the user never looks at something the mod meant to replace.
    const put = <T>(
      map: Map<string, T>,
      kind: string,
      id: unknown,
      clean: (id: string) => T,
      full: (item: T, id: string) => string | null,
    ): (() => void) => {
      const what = `${kind}${typeof id === 'string' ? ` "${id.slice(0, 80)}"` : ''}`;

      try {
        const key = modUiId(id);
        const value = clean(key);
        const problem = map.has(key) ? null : full(value, key);
        if (problem) throw new Error(problem);
        map.set(key, value);
        active.warnings.delete(what);
        notifyUi();

        return () => {
          if (map.get(key) !== value) return;
          map.delete(key);
          notifyUi();
        };
      } catch (err) {
        if (typeof id === 'string' && map.delete(id)) notifyUi();
        warn(what, err);

        return () => {};
      }
    };

    const atMost = (map: Map<string, unknown>, max: number) => () =>
      map.size >= max ? `a mod can have ${max} at most` : null;

    return {
      modId,
      manifest: item.manifest,
      folderPath: item.folderPath,
      storage: {
        get: <T = unknown>(key: string) =>
          this.store.getStorageValue<T>(modId, key),
        set: (key, value) => this.store.setStorageValue(modId, key, value),
        delete: key => this.store.deleteStorageValue(modId, key),
        all: () => this.store.allStorage(modId),
        forWorkspace: workspaceId => {
          const cleanWs = modUiId(workspaceId, 'workspaceId', 120);

          return {
            get: <T = unknown>(key: string) =>
              this.store.getWorkspaceStorageValue<T>(modId, cleanWs, key),
            set: (key, value) =>
              this.store.setWorkspaceStorageValue(modId, cleanWs, key, value),
            delete: key =>
              this.store.deleteWorkspaceStorageValue(modId, cleanWs, key),
            all: () => this.store.allWorkspaceStorage(modId, cleanWs),
          };
        },
      },
      secrets: {
        get: key => this.store.getSecret(modId, key),
        has: key => this.store.hasSecret(modId, key),
      },
      settings: (() => {
        const specs = item.manifest.settings ?? [];
        const byKey = new Map(specs.map(spec => [spec.key, spec]));

        const readKey = <T extends ModSettingValue = ModSettingValue>(
          key: string,
          workspaceId?: string,
        ): T | undefined => {
          const spec = byKey.get(key);
          if (!spec) return undefined;

          if (
            workspaceId &&
            this.store.hasWorkspaceSetting(modId, workspaceId, key)
          ) {
            return this.store.getWorkspaceSetting(modId, workspaceId, key) as
              | T
              | undefined;
          }

          if (this.store.hasSetting(modId, key)) {
            return this.store.getSetting(modId, key) as T | undefined;
          }

          return spec.default as T | undefined;
        };

        const readAll = (workspaceId?: string) => {
          const out: Record<string, ModSettingValue | undefined> = {};

          for (const spec of specs) {
            out[spec.key] = readKey(spec.key, workspaceId);
          }

          return out;
        };

        return {
          get: readKey,
          all: readAll,
          forWorkspace: workspaceId => {
            const cleanWs = modUiId(workspaceId, 'workspaceId', 120);

            return {
              get: <T extends ModSettingValue = ModSettingValue>(key: string) =>
                readKey<T>(key, cleanWs),
              all: () => readAll(cleanWs),
            };
          },
          onChange: fn => {
            active.settingChangeHandlers.add(fn);

            return () => active.settingChangeHandlers.delete(fn);
          },
        };
      })(),
      tools: {
        register: def => {
          requirePerm('agent.tools');
          const clean = cleanModToolDef(def);

          if (
            !active.tools.has(clean.name) &&
            active.tools.size >= MAX_TOOLS_PER_MOD
          ) {
            throw new Error(
              `Mod "${modId}" can register at most ${MAX_TOOLS_PER_MOD} agent tools.`,
            );
          }

          active.tools.set(clean.name, clean);

          if (!active.starting) {
            this.pushTools();
            this.deps.changed();
          }

          return () => {
            if (active.tools.get(clean.name) !== clean) return;
            active.tools.delete(clean.name);
            this.pushTools();
            this.deps.changed();
          };
        },
      },
      triggers: {
        register: def => {
          requirePerm('bots.triggers');
          const clean = cleanTriggerEventDef(def);

          if (
            !active.triggerEvents.has(clean.id) &&
            active.triggerEvents.size >= MAX_TRIGGER_EVENTS_PER_MOD
          ) {
            throw new Error(
              `Mod "${modId}" can register at most ${MAX_TRIGGER_EVENTS_PER_MOD} trigger events.`,
            );
          }

          active.triggerEvents.set(clean.id, clean);

          if (!active.starting) {
            this.deps.changed();
          }

          return () => {
            if (active.triggerEvents.get(clean.id) !== clean) return;
            active.triggerEvents.delete(clean.id);
            this.deps.changed();
          };
        },
        emit: (eventId, input) => {
          requirePerm('bots.triggers');
          if (this.active.get(modId) !== active) return;

          if (
            typeof eventId !== 'string' ||
            !active.triggerEvents.has(eventId)
          ) {
            throw new Error(
              `triggers.emit: event "${String(eventId)}" is not registered by mod "${modId}". Call ctx.triggers.register(...) first.`,
            );
          }

          const now = Date.now();
          const cutoff = now - TRIGGER_RATE_WINDOW_MS;

          while (
            active.triggerEmitTimestamps.length > 0 &&
            active.triggerEmitTimestamps[0]! < cutoff
          ) {
            active.triggerEmitTimestamps.shift();
          }

          if (
            active.triggerEmitTimestamps.length >= MAX_TRIGGER_EMITS_PER_MINUTE
          ) {
            warn(
              `triggers.emit("${eventId}")`,
              `rate limit exceeded (${MAX_TRIGGER_EMITS_PER_MINUTE} events/min); dropping event`,
            );

            return;
          }

          const clean = cleanTriggerEmitInput(eventId, input);
          active.triggerEmitTimestamps.push(now);

          this.deps.emitTrigger?.({
            source: 'mod',
            modId,
            type: eventId,
            at: now,
            fields: clean.fields,
            summary: clean.summary,
            details: clean.details,
            ...(clean.threadId ? {threadId: clean.threadId} : {}),
          });
        },
      },
      rpc: {
        handle: (method, fn) => {
          active.rpcHandlers.set(method, fn);

          return () => {
            if (active.rpcHandlers.get(method) === fn) {
              active.rpcHandlers.delete(method);
            }
          };
        },
      },
      onThreadEvent: fn => {
        requirePerm('threads.events');
        active.threadEventHandlers.add(fn);

        return () => active.threadEventHandlers.delete(fn);
      },
      onTurnFinished: fn => {
        requirePerm('threads.events');
        active.turnFinishedHandlers.add(fn);

        return () => active.turnFinishedHandlers.delete(fn);
      },
      onBotEvent: fn => {
        requirePerm('bots.events');
        active.botEventHandlers.add(fn);

        return () => active.botEventHandlers.delete(fn);
      },
      extendBotPrompt: fn => {
        requirePerm('bots.prompt');
        active.botPromptExtenders.add(fn);

        return () => active.botPromptExtenders.delete(fn);
      },
      extendThreadPrompt: fn => {
        requirePerm('threads.prompt');
        active.threadPromptExtenders.add(fn);
        if (!active.starting) this.pushTools();

        return () => {
          if (active.threadPromptExtenders.delete(fn)) {
            this.pushTools();
          }
        };
      },
      bots: {
        all: () => {
          requirePerm('bots.read');

          return this.deps.allBots();
        },
        get: id => {
          requirePerm('bots.read');

          return this.deps.getBot(id);
        },
        ofThread: threadId => {
          requirePerm('bots.read');

          return this.deps.botOfThread(threadId);
        },
        deliver: (threadId, message) => {
          requirePerm('threads.deliver');

          return this.deps.deliver(threadId, {
            ...message,
            external: message.external ?? {modId},
          });
        },
      },
      threads: {
        events: threadId => {
          requirePerm('threads.events');

          return this.deps.events(threadId);
        },
        running: threadId => {
          requirePerm('threads.events');

          return this.deps.running(threadId);
        },
        owner: threadId => {
          requirePerm('threads.events');

          return this.deps.threadOwner(threadId);
        },
        respondApproval: (threadId, msg) => {
          requirePerm('threads.approvals');

          return this.deps.respondApproval(threadId, msg);
        },
        saveAttachment: (threadId, input) => {
          requirePerm('threads.attachments');

          return this.deps.saveAttachment(threadId, input);
        },
        workspaceDirs: threadId => {
          requirePerm('threads.events');

          return this.deps.workspaceDirs(threadId);
        },
        create: async (input?: ModCreateThreadInput) => {
          requirePerm('threads.create');

          if (!this.deps.createThread) {
            throw new Error(
              'threads.create is not available in this host environment.',
            );
          }

          const created = this.deps.createThread(input ?? {});
          this.store.setOwnedThread(modId, created.id, {
            ...(input?.groupKey ? {groupKey: input.groupKey} : {}),
            ...(input?.mcpServers?.length
              ? {mcpServers: input.mcpServers.slice(0, 20)}
              : {}),
            ...(input?.systemPrompt
              ? {
                  systemPrompt: input.systemPrompt.slice(
                    0,
                    MAX_THREAD_PROMPT_CHARS,
                  ),
                }
              : {}),
          });

          return created;
        },
        listMine: (groupKey?: string) => {
          if (!perms.has('threads.create') && !perms.has('workspace.read')) {
            requirePerm('threads.create');
          }

          const raw = this.store.getOwnedThreads(modId);

          const out: ModCreatedThreadInfo[] = [];

          for (const [tid, meta] of Object.entries(raw)) {
            if (groupKey && meta.groupKey !== groupKey) continue;
            const live = this.deps.threadMeta?.(tid);
            if (!live) continue;

            out.push({
              ...live,
              ...(meta.groupKey ? {groupKey: meta.groupKey} : {}),
            });
          }

          return out.sort((a, b) => b.updatedAt - a.updatedAt);
        },
        draft: async input => {
          requirePerm('threads.draft');

          // It takes over the window, so only in answer to something: not from a timer or a finished turn.
          if (!active.handling)
            throw new Error(
              'threads.draft only works while the mod handles a command, menu item or RPC call.',
            );

          this.deps.draftThread(parseDraftInput(input), item.manifest.name);
        },
      },
      emit: (event, data) => {
        if (this.active.get(modId) !== active) return;

        try {
          // Checked here because data the window can't receive would fail far from the mod that sent it.
          structuredClone(data);
        } catch {
          warn(
            `event "${String(event).slice(0, 80)}"`,
            'its data must be plain data',
          );

          return;
        }

        this.deps.emitEvent?.({modId, event, data});
      },
      ui: {
        registerPanel: def => {
          requirePerm('ui.slots');

          return put(
            active.panels,
            'panel',
            def?.id,
            () => cleanPanel(def),
            atMost(active.panels, MOD_UI_LIMITS.panels),
          );
        },
        registerRailPage: def => {
          requirePerm('ui.slots');

          return put(
            active.railPages,
            'page',
            def?.id,
            () => cleanRailPage(def),
            atMost(active.railPages, MOD_UI_LIMITS.railPages),
          );
        },
        registerArtifact: def => {
          requirePerm('ui.slots');

          return put(
            active.artifacts,
            'artifact',
            def?.id,
            () => cleanArtifact(def),
            atMost(active.artifacts, MOD_UI_LIMITS.artifacts),
          );
        },
        setRailSidebar: (pageId, nav) => {
          requirePerm('ui.slots');
          const cleanId = modUiId(pageId, 'pageId');

          if (nav === null) {
            if (active.railSidebars.delete(cleanId)) notifyUi();

            return;
          }

          active.railSidebars.set(cleanId, cleanRailNav(nav));
          notifyUi();
        },
        setRailHeaderActions: (pageId, actions) => {
          requirePerm('ui.slots');
          const cleanId = modUiId(pageId, 'pageId');
          active.railHeaderActions.set(
            cleanId,
            cleanRailHeaderActions(actions),
          );

          notifyUi();
        },
        setRailThread: (pageId, threadId) => {
          requirePerm('ui.slots');
          const cleanId = modUiId(pageId, 'pageId');

          if (!active.railPages.has(cleanId)) {
            throw new Error(
              `Mod "${modId}" has no registered rail page "${cleanId}".`,
            );
          }

          if (threadId === null) {
            active.railThreads.delete(cleanId);
          } else {
            const cleanThreadId = cleanPlainText(
              threadId,
              'ui.setRailThread: threadId',
              120,
              true,
            )!;

            active.railThreads.set(cleanId, {threadId: cleanThreadId});
          }

          notifyUi();
          this.deps.uiEffect?.({
            kind: 'open-rail-thread',
            modId,
            modName: item.manifest.name,
            pageId: cleanId,
            threadId,
          });
        },
        registerCommand: def => {
          requirePerm('ui.slots');

          return put(
            active.commands,
            'command',
            def?.id,
            () => cleanCommand(def),
            atMost(active.commands, MOD_UI_LIMITS.commands),
          );
        },
        registerThreadMenu: def => {
          requirePerm('ui.slots');

          return put(
            active.threadMenus,
            'menu item',
            def?.id,
            () => cleanMenu(def),
            atMost(active.threadMenus, MOD_UI_LIMITS.menuItems),
          );
        },
        registerWorkspaceMenu: def => {
          requirePerm('ui.slots');

          return put(
            active.workspaceMenus,
            'workspace menu item',
            def?.id,
            () => cleanMenu(def),
            atMost(active.workspaceMenus, MOD_UI_LIMITS.menuItems),
          );
        },
        registerSourceControlMenu: def => {
          requirePerm('ui.slots');

          return put(
            active.sourceControlMenus,
            'Source Control menu item',
            def?.id,
            () => cleanMenu(def),
            atMost(active.sourceControlMenus, MOD_UI_LIMITS.menuItems),
          );
        },
        setThreadBadge: (threadId, badge) => {
          requirePerm('ui.slots');

          if (badge === null) {
            if (active.threadBadges.delete(threadId)) notifyUi();

            return;
          }

          const byId = active.threadBadges.get(threadId) ?? new Map();
          put(
            byId,
            'thread badge',
            badge?.id ?? 'default',
            () => cleanThreadBadge(badge),
            () => {
              if (typeof threadId !== 'string') return 'no thread was given';

              if (byId.size >= MOD_UI_LIMITS.badgesPerThread) {
                return `a thread can have ${MOD_UI_LIMITS.badgesPerThread} at most`;
              }

              return !active.threadBadges.has(threadId) &&
                active.threadBadges.size >= MOD_UI_LIMITS.badgedThreads
                ? `a mod can mark ${MOD_UI_LIMITS.badgedThreads} threads at most`
                : null;
            },
          );

          if (byId.size > 0) active.threadBadges.set(threadId, byId);
          else active.threadBadges.delete(threadId);
        },
        setStatusPill: (id, pill) => {
          requirePerm('ui.slots');

          if (pill === null) {
            if (active.statusPills.delete(id)) notifyUi();

            return;
          }

          const inSlot = (clean: ModStatusPillInput, own: string) =>
            [...active.statusPills].filter(
              ([other, p]) => other !== own && p.slot === clean.slot,
            ).length;

          put(
            active.statusPills,
            'status pill',
            id,
            own => {
              const clean = cleanStatusPill(pill);

              // Checked for an existing pill too, which can move to another slot.
              if (inSlot(clean, own) >= MOD_UI_LIMITS.pillsPerSlot) {
                throw new Error(
                  `a mod can have ${MOD_UI_LIMITS.pillsPerSlot} at most in "${clean.slot}"`,
                );
              }

              return clean;
            },
            () => null,
          );
        },
        setComposerBanner: (id, banner) => {
          requirePerm('ui.slots');

          if (banner === null) {
            if (active.composerBanners.delete(id)) notifyUi();

            return;
          }

          put(
            active.composerBanners,
            'composer banner',
            id,
            () => cleanComposerBanner(banner),
            atMost(active.composerBanners, MOD_UI_LIMITS.banners),
          );
        },
        notify: input => {
          requirePerm('ui.slots');
          if (this.active.get(modId) !== active) return;
          const effect = parseNotifyInput(input, modId, item.manifest.name);
          this.deps.uiEffect?.(effect);
        },
        openThread: async threadId => {
          requirePerm('ui.slots');

          if (!active.handling) {
            throw new Error(
              'ui.openThread only works while the mod handles a command, menu item or RPC call.',
            );
          }

          const cleanId = cleanPlainText(
            threadId,
            'ui.openThread: threadId',
            120,
            true,
          )!;

          if (this.deps.hasThread && !this.deps.hasThread(cleanId)) {
            throw new Error(`There is no thread with id "${cleanId}".`);
          }

          this.deps.uiEffect?.({
            kind: 'open-thread',
            modId,
            modName: item.manifest.name,
            threadId: cleanId,
          });
        },
        openFile: async (path, options) => {
          requirePerm('ui.slots');

          if (!active.handling) {
            throw new Error(
              'ui.openFile only works while the mod handles a command, menu item or RPC call.',
            );
          }

          const clean = parseOpenFileInput(path, options);
          this.deps.uiEffect?.({
            kind: 'open-file',
            modId,
            modName: item.manifest.name,
            ...clean,
          });
        },
        openPanel: async panelId => {
          requirePerm('ui.slots');

          if (!active.handling) {
            throw new Error(
              'ui.openPanel only works while the mod handles a command, menu item or RPC call.',
            );
          }

          const cleanId = cleanPlainText(
            panelId,
            'ui.openPanel: panelId',
            80,
            true,
          )!;

          if (!active.panels.has(cleanId)) {
            throw new Error(
              `Mod "${modId}" has no registered panel "${cleanId}".`,
            );
          }

          this.deps.uiEffect?.({
            kind: 'open-panel',
            modId,
            modName: item.manifest.name,
            panelId: cleanId,
          });
        },
        closePanel: async () => {
          requirePerm('ui.slots');

          if (!active.handling) {
            throw new Error(
              'ui.closePanel only works while the mod handles a command, menu item or RPC call.',
            );
          }

          this.deps.uiEffect?.({
            kind: 'close-panel',
            modId,
            modName: item.manifest.name,
          });
        },
        openArtifact: async (
          artifactId: string,
          options?: ModOpenArtifactOptions,
        ) => {
          requirePerm('ui.slots');

          const cleanId = cleanPlainText(
            artifactId,
            'ui.openArtifact: artifactId',
            80,
            true,
          )!;

          const def = active.artifacts.get(cleanId);

          if (!def) {
            throw new Error(
              `Mod "${modId}" has no registered artifact "${cleanId}".`,
            );
          }

          const title = options?.title
            ? cleanPlainText(options.title, 'ui.openArtifact: title', 80, false)
            : def.title;

          const instanceKey = options?.instanceKey
            ? cleanPlainText(
                options.instanceKey,
                'ui.openArtifact: instanceKey',
                80,
                false,
              )
            : undefined;

          this.deps.uiEffect?.({
            kind: 'open-artifact',
            modId,
            modName: item.manifest.name,
            artifactId: cleanId,
            ...(title ? {title} : {}),
            ...(instanceKey ? {instanceKey} : {}),
            ...(options?.params && typeof options.params === 'object'
              ? {params: options.params}
              : {}),
            ...(options?.split === true ? {split: true} : {}),
          });
        },
        openRailPage: async pageId => {
          requirePerm('ui.slots');

          if (!active.handling) {
            throw new Error(
              'ui.openRailPage only works while the mod handles a command, menu item or RPC call.',
            );
          }

          const cleanId = cleanPlainText(
            pageId,
            'ui.openRailPage: pageId',
            80,
            true,
          )!;

          if (!active.railPages.has(cleanId)) {
            throw new Error(
              `Mod "${modId}" has no registered rail page "${cleanId}".`,
            );
          }

          this.deps.uiEffect?.({
            kind: 'open-rail',
            modId,
            modName: item.manifest.name,
            pageId: cleanId,
          });
        },
        openExternal: async rawUrl => {
          requirePerm('ui.slots');

          if (!active.handling) {
            throw new Error(
              'ui.openExternal only works while the mod handles a command, menu item or RPC call.',
            );
          }

          if (
            typeof rawUrl !== 'string' ||
            !rawUrl.trim() ||
            rawUrl.length > 2048
          ) {
            throw new Error(
              'ui.openExternal: url must be a non-empty http(s) URL.',
            );
          }

          let parsed: URL;

          try {
            parsed = new URL(rawUrl.trim());
          } catch {
            throw new Error('ui.openExternal: invalid URL.');
          }

          if (
            (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
            parsed.username ||
            parsed.password
          ) {
            throw new Error(
              'ui.openExternal: only http(s) URLs without embedded credentials are allowed.',
            );
          }

          this.deps.uiEffect?.({
            kind: 'open-external',
            modId,
            modName: item.manifest.name,
            url: parsed.href,
          });
        },
        confirm: async input => {
          requirePerm('ui.slots');

          if (!active.handling) {
            throw new Error(
              'ui.confirm only works while the mod handles a command, menu item or RPC call.',
            );
          }

          if (!input || typeof input !== 'object') {
            throw new Error('ui.confirm: expected an object with a title.');
          }

          const raw = input as Partial<ModConfirmInput>;
          const title = cleanPlainText(
            raw.title,
            'ui.confirm: title',
            160,
            true,
          )!;

          const message = cleanPlainText(
            raw.message,
            'ui.confirm: message',
            600,
            false,
          );

          const confirmLabel = cleanPlainText(
            raw.confirmLabel,
            'ui.confirm: confirmLabel',
            48,
            false,
          );

          const cancelLabel = cleanPlainText(
            raw.cancelLabel,
            'ui.confirm: cancelLabel',
            48,
            false,
          );

          const res = await this.requestPrompt(
            modId,
            active,
            'confirm',
            id => ({
              requestId: id,
              modId,
              modName: item.manifest.name,
              kind: 'confirm',
              title,
              ...(message ? {message} : {}),
              ...(confirmLabel ? {confirmLabel} : {}),
              ...(cancelLabel ? {cancelLabel} : {}),
              ...(raw.destructive ? {destructive: true} : {}),
            }),
          );

          return !res.cancelled && res.value === true;
        },
        pick: async input => {
          requirePerm('ui.slots');

          if (!active.handling) {
            throw new Error(
              'ui.pick only works while the mod handles a command, menu item or RPC call.',
            );
          }

          if (!input || typeof input !== 'object') {
            throw new Error(
              'ui.pick: expected an object with title and options.',
            );
          }

          const raw = input as Partial<ModPickInput>;
          const title = cleanPlainText(raw.title, 'ui.pick: title', 160, true)!;
          const message = cleanPlainText(
            raw.message,
            'ui.pick: message',
            600,
            false,
          );

          const placeholder = cleanPlainText(
            raw.placeholder,
            'ui.pick: placeholder',
            120,
            false,
          );

          if (!Array.isArray(raw.options) || raw.options.length === 0) {
            throw new Error('ui.pick: options must be a non-empty array.');
          }

          if (raw.options.length > 50) {
            throw new Error('ui.pick: at most 50 options are allowed.');
          }

          const options: ModPickOptionView[] = raw.options.map((opt, idx) => {
            if (!opt || typeof opt !== 'object') {
              throw new Error(`ui.pick: option[${idx}] must be an object.`);
            }

            const value = cleanPlainText(
              opt.value,
              `ui.pick: option[${idx}].value`,
              120,
              true,
            )!;

            const label = cleanPlainText(
              opt.label,
              `ui.pick: option[${idx}].label`,
              120,
              true,
            )!;

            const description = cleanPlainText(
              opt.description,
              `ui.pick: option[${idx}].description`,
              240,
              false,
            );

            return {value, label, ...(description ? {description} : {})};
          });

          const res = await this.requestPrompt(modId, active, 'pick', id => ({
            requestId: id,
            modId,
            modName: item.manifest.name,
            kind: 'pick',
            title,
            ...(message ? {message} : {}),
            ...(placeholder ? {placeholder} : {}),
            options,
          }));

          if (res.cancelled || typeof res.value !== 'string') return null;

          return options.some(o => o.value === res.value) ? res.value : null;
        },
        prompt: async input => {
          requirePerm('ui.slots');

          if (!active.handling) {
            throw new Error(
              'ui.prompt only works while the mod handles a command, menu item or RPC call.',
            );
          }

          if (!input || typeof input !== 'object') {
            throw new Error('ui.prompt: expected an object with a title.');
          }

          const raw = input as Partial<ModPromptInput>;
          const title = cleanPlainText(
            raw.title,
            'ui.prompt: title',
            160,
            true,
          )!;

          const message = cleanPlainText(
            raw.message,
            'ui.prompt: message',
            600,
            false,
          );

          const placeholder = cleanPlainText(
            raw.placeholder,
            'ui.prompt: placeholder',
            120,
            false,
          );

          const defaultValue =
            typeof raw.defaultValue === 'string'
              ? raw.defaultValue.slice(0, 2000)
              : undefined;

          const confirmLabel = cleanPlainText(
            raw.confirmLabel,
            'ui.prompt: confirmLabel',
            48,
            false,
          );

          const res = await this.requestPrompt(modId, active, 'prompt', id => ({
            requestId: id,
            modId,
            modName: item.manifest.name,
            kind: 'prompt',
            title,
            ...(message ? {message} : {}),
            ...(placeholder ? {placeholder} : {}),
            ...(defaultValue !== undefined ? {defaultValue} : {}),
            ...(confirmLabel ? {confirmLabel} : {}),
          }));

          if (res.cancelled || typeof res.value !== 'string') return null;

          return res.value;
        },
      },
      workspace: {
        workspaces: () => {
          requirePerm('workspace.read');

          return this.deps.workspaces?.() ?? [];
        },
        list: () => {
          requirePerm('workspace.read');

          return this.deps.workspaces?.() ?? [];
        },
        projects: () => {
          requirePerm('workspace.read');

          return this.deps.workspaces?.() ?? [];
        },
        threads: workspaceId => {
          requirePerm('workspace.read');

          return this.deps.threads?.(workspaceId) ?? [];
        },
        enabledIds: () => {
          const scoped = this.store.record(modId)?.enabledWorkspaces;

          return scoped === undefined ? null : [...scoped];
        },
        isEnabled: workspaceId =>
          this.isEnabledForWorkspace(modId, workspaceId),
        onEnabledChange: fn => {
          active.workspaceEnabledChangeHandlers.add(fn);

          return () => active.workspaceEnabledChangeHandlers.delete(fn);
        },
      },
      mcp: createModMcpApi({
        modId,
        modName: item.manifest.name,
        manifest: item.manifest,
        bridge: this.deps.mcp,
        defaultTimeoutMs: ACTION_TIMEOUT_MS,
        hasPerm: perm => perms.has(perm),
        requirePerm,
        onChangeRegister: fn => {
          active.mcpChangeHandlers.add(fn);

          return () => active.mcpChangeHandlers.delete(fn);
        },
        trackRunning: abortFn => {
          active.running.add(abortFn);

          return () => active.running.delete(abortFn);
        },
        confirmWrite: async input => {
          const result = await this.requestPrompt(
            modId,
            active,
            'confirm',
            requestId => ({
              requestId,
              modId,
              modName: item.manifest.name,
              kind: 'confirm',
              title: input.title,
              message: input.message,
              confirmLabel: input.confirmLabel,
              cancelLabel: input.cancelLabel,
              destructive: input.destructive,
            }),
          );

          return Boolean(!result.cancelled && result.value === true);
        },
      }),
      tasks: (() => {
        const sanitizeTask = (
          item: TodoItem,
        ): TodoItem & {projectId?: string | null} => {
          const cloned = structuredClone(item) as TodoItem & {
            projectId?: string | null;
            thread?: TodoItem['thread'] & {projectId?: string};
          };

          if (cloned.workspaceId !== undefined) {
            cloned.projectId = cloned.workspaceId;
          }

          if (cloned.thread) {
            if (cloned.thread.workspaceId !== undefined) {
              cloned.thread.projectId = cloned.thread.workspaceId;
            }

            if (!perms.has('threads.events')) {
              delete cloned.thread.summary;
            }
          }

          return cloned;
        };

        return {
          list: (filter?: ModTaskFilter) => {
            requirePerm('tasks.read');

            return (this.deps.tasks?.list(filter) ?? []).map(sanitizeTask);
          },
          get: (id: string) => {
            requirePerm('tasks.read');

            if (typeof id !== 'string' || !id.trim()) {
              throw new Error('tasks.get: id must be a non-empty string.');
            }

            const item = this.deps.tasks?.get(id.trim());

            return item ? sanitizeTask(item) : undefined;
          },
          forThread: (threadId: string) => {
            requirePerm('tasks.read');

            if (typeof threadId !== 'string' || !threadId.trim()) {
              throw new Error(
                'tasks.forThread: threadId must be a non-empty string.',
              );
            }

            return (this.deps.tasks?.forThread(threadId.trim()) ?? []).map(
              sanitizeTask,
            );
          },
          create: async (input: TodoCreateInput & {projectId?: string}) => {
            requirePerm('tasks.write');
            requirePerm('tasks.read');

            if (!this.deps.tasks) {
              throw new Error(
                'tasks.create is not available in this host environment.',
              );
            }

            const normalized =
              input &&
              typeof input === 'object' &&
              input.workspaceId === undefined &&
              input.projectId !== undefined
                ? {...input, workspaceId: input.projectId}
                : input;

            const parsed = TodoCreateInput.parse(normalized);

            if (parsed.runInLoop) {
              throw new Error(
                'tasks.create: runInLoop is not supported in the mod Tasks API. Create a mod-owned thread via ctx.threads.create and link it with ctx.tasks.linkThread instead.',
              );
            }

            return sanitizeTask(await this.deps.tasks.create(parsed));
          },
          update: async (
            id: string,
            patch: Omit<TodoUpdateInput, 'id'> & {projectId?: string | null},
          ) => {
            requirePerm('tasks.write');
            requirePerm('tasks.read');

            if (!this.deps.tasks) {
              throw new Error(
                'tasks.update is not available in this host environment.',
              );
            }

            if (typeof id !== 'string' || !id.trim()) {
              throw new Error('tasks.update: id must be a non-empty string.');
            }

            const normalizedPatch =
              patch &&
              typeof patch === 'object' &&
              patch.workspaceId === undefined &&
              patch.projectId !== undefined
                ? {...patch, workspaceId: patch.projectId}
                : patch;

            const parsed = TodoUpdateInput.parse({
              ...normalizedPatch,
              id: id.trim(),
            });

            return sanitizeTask(await this.deps.tasks.update(parsed));
          },
          linkThread: async (taskId: string, threadId: string) => {
            requirePerm('tasks.write');
            requirePerm('tasks.read');

            if (!this.deps.tasks) {
              throw new Error(
                'tasks.linkThread is not available in this host environment.',
              );
            }

            if (typeof taskId !== 'string' || !taskId.trim()) {
              throw new Error('tasks.linkThread: taskId is required.');
            }

            if (typeof threadId !== 'string' || !threadId.trim()) {
              throw new Error('tasks.linkThread: threadId is required.');
            }

            return sanitizeTask(
              await this.deps.tasks.linkThread(taskId.trim(), threadId.trim()),
            );
          },
          unlinkThread: async (taskId: string) => {
            requirePerm('tasks.write');
            requirePerm('tasks.read');

            if (!this.deps.tasks) {
              throw new Error(
                'tasks.unlinkThread is not available in this host environment.',
              );
            }

            if (typeof taskId !== 'string' || !taskId.trim()) {
              throw new Error('tasks.unlinkThread: taskId is required.');
            }

            return sanitizeTask(
              await this.deps.tasks.unlinkThread(taskId.trim()),
            );
          },
          onChange: fn => {
            requirePerm('tasks.read');

            if (typeof fn !== 'function') {
              throw new Error('tasks.onChange: callback must be a function.');
            }

            active.taskChangeHandlers.add(fn);

            return () => active.taskChangeHandlers.delete(fn);
          },
        };
      })(),
      log: {
        info: (...args) => {
          console.info(`[mod:${modId}]`, ...args);
          this.appendLog(modId, 'info', 'host', formatLogArgs(args));
        },
        warn: (...args) => {
          console.warn(`[mod:${modId}]`, ...args);
          this.appendLog(modId, 'warn', 'host', formatLogArgs(args));
        },
        error: (...args) => {
          console.error(`[mod:${modId}]`, ...args);
          this.appendLog(modId, 'error', 'host', formatLogArgs(args));
        },
      },
    };
  }

  private async startMod(item: DiscoveredMod): Promise<void> {
    await this.stopMod(item.id);
    if (!item.manifest.host) return;

    let loadedDef: HostModDefinition | undefined;

    try {
      const fingerprint = this.modFingerprint(item);
      const def = await this.loadHostModule(item);
      loadedDef = def;
      const active: ActiveMod = {
        canOpenBrowserTab:
          item.manifest.permissions?.includes('browser.open') ?? false,
        def,
        fingerprint,
        threadEventHandlers: new Set(),
        turnFinishedHandlers: new Set(),
        botEventHandlers: new Set(),
        mcpChangeHandlers: new Set(),
        taskChangeHandlers: new Set(),
        settingChangeHandlers: new Set(),
        workspaceEnabledChangeHandlers: new Set(),
        botPromptExtenders: new Set(),
        threadPromptExtenders: new Set(),
        tools: new Map(),
        triggerEvents: new Map(),
        triggerEmitTimestamps: [],
        rpcHandlers: new Map(),
        panels: new Map(),
        railPages: new Map(),
        artifacts: new Map(),
        railSidebars: new Map(),
        railHeaderActions: new Map(),
        railThreads: new Map(),
        commands: new Map(),
        threadMenus: new Map(),
        workspaceMenus: new Map(),
        sourceControlMenus: new Map(),
        threadBadges: new Map(),
        statusPills: new Map(),
        composerBanners: new Map(),
        starting: true,
        handling: 0,
        prompting: 0,
        version: ++this.uiVersion,
        failures: new Map(),
        running: new Set(),
        warnings: new Map(),
      };

      const ctx = this.createContext(item, active);
      this.active.set(item.id, active);

      if (def.onStart) {
        await withTimeout(
          Promise.resolve(def.onStart(ctx)),
          MOD_START_TIMEOUT_MS,
          `Starting mod "${item.id}"`,
        );
      }

      active.starting = false;
      this.runtimeErrors.delete(item.id);
      this.pushUi();

      if (active.tools.size > 0 || active.threadPromptExtenders.size > 0) {
        this.pushTools();
      }
    } catch (err) {
      if (loadedDef?.onStop) {
        try {
          await loadedDef.onStop();
        } catch (stopErr) {
          console.error(
            `[mod:${item.id}] error cleaning up after failed start:`,
            stopErr,
          );
        }
      }

      this.active.delete(item.id);
      this.pushUi();
      const msg = errorMessage(err);
      this.runtimeErrors.set(item.id, {
        error: msg,
        count: 1,
        fingerprint: this.modFingerprint(item),
        wasAutoDisabled: true,
      });

      this.store.updateRecord(item.id, {enabled: false});
      this.appendLog(item.id, 'error', 'host', `Failed to start: ${msg}`);
      console.error(`[mod:${item.id}] failed to start:`, err);
    }
  }

  private async stopMod(modId: string): Promise<void> {
    const active = this.active.get(modId);
    if (!active) return;

    this.active.delete(modId);
    for (const end of active.running) end();
    active.threadEventHandlers.clear();
    active.turnFinishedHandlers.clear();
    active.botEventHandlers.clear();
    active.mcpChangeHandlers.clear();
    active.taskChangeHandlers.clear();
    active.settingChangeHandlers.clear();
    active.workspaceEnabledChangeHandlers.clear();
    active.botPromptExtenders.clear();
    const hadTools =
      active.tools.size > 0 || active.threadPromptExtenders.size > 0;

    active.threadPromptExtenders.clear();
    active.tools.clear();
    active.triggerEvents.clear();
    active.triggerEmitTimestamps.length = 0;

    for (const [reqId, pending] of this.pendingPrompts) {
      if (pending.modId !== modId) continue;
      this.pendingPrompts.delete(reqId);
      clearTimeout(pending.timer);
      this.deps.uiEffect?.({
        kind: 'dismiss-prompt',
        modId,
        modName: pending.modName,
        requestId: reqId,
      });

      pending.resolve({requestId: reqId, cancelled: true});
    }

    const hadUi =
      active.panels.size > 0 ||
      active.railPages.size > 0 ||
      active.commands.size > 0 ||
      active.threadMenus.size > 0 ||
      active.workspaceMenus.size > 0 ||
      active.sourceControlMenus.size > 0 ||
      active.threadBadges.size > 0 ||
      active.statusPills.size > 0 ||
      active.composerBanners.size > 0;

    active.rpcHandlers.clear();
    active.panels.clear();
    active.railPages.clear();
    active.commands.clear();
    active.threadMenus.clear();
    active.workspaceMenus.clear();
    active.sourceControlMenus.clear();
    active.threadBadges.clear();
    active.statusPills.clear();
    active.composerBanners.clear();

    if (hadUi) this.pushUi();
    if (hadTools) this.pushTools();

    try {
      await active.def.onStop?.();
    } catch (err) {
      console.warn(`[mod:${modId}] onStop threw:`, err);
    }
  }

  private requestPrompt(
    modId: string,
    active: ActiveMod,
    kind: 'confirm' | 'pick' | 'prompt',
    build: (requestId: string) => ModPromptRequest,
  ): Promise<ModPromptResponseInput> {
    if (!this.deps.promptRequest) {
      return Promise.resolve({requestId: '', cancelled: true});
    }

    const requestId = randomUUID();
    const request = build(requestId);
    const actionTimer = this.actionTimerStorage.getStore();
    active.prompting += 1;
    actionTimer?.pause();

    let finished = false;

    const finish = () => {
      if (finished) return;
      finished = true;
      active.prompting = Math.max(0, active.prompting - 1);
      actionTimer?.resume();
    };

    return new Promise<ModPromptResponseInput>(
      (resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          if (!this.pendingPrompts.delete(requestId)) return;
          finish();
          this.deps.uiEffect?.({
            kind: 'dismiss-prompt',
            modId,
            modName: request.modName,
            requestId,
          });

          resolvePromise({requestId, cancelled: true});
        }, PROMPT_TIMEOUT_MS);

        timer.unref?.();

        this.pendingPrompts.set(requestId, {
          modId,
          modName: request.modName,
          kind,
          resolve: res => {
            finish();
            resolvePromise(res);
          },
          reject: err => {
            finish();
            rejectPromise(err);
          },
          timer,
        });

        this.deps.promptRequest?.(request);
      },
    );
  }

  private runSafe(
    modId: string,
    active: ActiveMod,
    handler: unknown,
    fn: () => void | Promise<void>,
  ): void {
    try {
      const out = fn();

      if (out && typeof (out as Promise<void>).then === 'function') {
        void (out as Promise<void>).then(
          () => this.recordSuccess(modId, active, handler),
          err => this.recordRuntimeError(modId, active, err, handler),
        );
      } else {
        this.recordSuccess(modId, active, handler);
      }
    } catch (err) {
      this.recordRuntimeError(modId, active, err, handler);
    }
  }

  /** The same thing works again, so its earlier failures no longer count against the mod. */
  private recordSuccess(modId: string, active: ActiveMod, key: unknown): void {
    if (!active.failures.delete(key)) return;
    if (this.active.get(modId) === active) this.deps.changed();
  }

  private recordRuntimeError(
    modId: string,
    active: ActiveMod,
    err: unknown,
    key: unknown,
  ): void {
    // Late news from a run that was stopped or reloaded says nothing about the one that replaced it.
    if (this.active.get(modId) !== active) return;

    const msg = errorMessage(err);
    const count = (active.failures.get(key)?.count ?? 0) + 1;
    // Deleted first so the latest failure is the last one in the map.
    active.failures.delete(key);
    active.failures.set(key, {count, error: msg});
    this.appendLog(
      modId,
      'error',
      'host',
      `Runtime error (${String(key)}): ${msg}`,
    );

    console.error(`[mod:${modId}] runtime error (${count}):`, err);

    if (count >= MAX_RUNTIME_ERRORS) {
      this.runtimeErrors.set(modId, {
        error: `Stopped working after ${count} errors in a row: ${msg}`,
        count,
        fingerprint: active.fingerprint,
        wasAutoDisabled: true,
      });

      this.store.updateRecord(modId, {enabled: false});
      void this.stopMod(modId).finally(() => this.deps.changed());
    } else {
      this.deps.changed();
    }
  }
}
