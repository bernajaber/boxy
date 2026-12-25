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
import {
  type ModCommandContribution,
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
  type ModRenderContext,
  type ModScope,
  type ModSettingSpec,
  type ModSettingValue,
  type ModSettingView,
  type ModStatus,
  type ModStatusPillContribution,
  type ModThreadBadgeContribution,
  type ModMenuContribution,
  type ModUiActionInput,
  type ModUiEffect,
  type ModUiRenderInput,
  type ModUiRenderResult,
  type ModUiSnapshot,
  type ModsView,
  type ModView,
} from '@n8n-werk/protocol/host-api/mods';
import type {ShowViewInput} from '@n8n-werk/protocol/host-api/views';

import {DEFAULT_GROUP_ID, ModStore} from './mod-store';
import {
  cleanCommand,
  cleanComposerBanner,
  cleanPanel,
  cleanRailPage,
  cleanStatusPill,
  cleanThreadBadge,
  cleanMenu,
  MOD_UI_LIMITS,
  modUiId,
} from './mod-ui-input';
import type {
  BotModEvent,
  BotPromptAddition,
  HostModContext,
  HostModDefinition,
  ModBotInfo,
  ModCommandDef,
  ModComposerBannerInput,
  ModConfirmInput,
  ModDeliverMessage,
  ModDraftThreadInput,
  ModNotifyInput,
  ModOpenFileOptions,
  ModPanelDef,
  ModPickInput,
  ModProjectInfo,
  ModPromptInput,
  ModRailPageDef,
  ModSaveAttachmentInput,
  ModStatusPillInput,
  ModThreadBadgeInput,
  ModThreadInfo,
  ModThreadPromptContext,
  ModToolDef,
  ModMcpCallOptions,
  ModMcpCallResult,
  ModMcpServerStatus,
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
  projects?(): ModProjectInfo[];
  threads?(projectId?: string): ModThreadInfo[];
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
  /** Pushes a one-shot UI effect (toast notification or navigation) to the renderer. */
  uiEffect?(effect: ModUiEffect): void;
  /** Pushes an interactive prompt dialog request (confirm/pick/prompt) to the renderer. */
  promptRequest?(request: ModPromptRequest): void;
  mcp?: {
    server(name: string): ModMcpServerStatus;
    call(
      server: string,
      tool: string,
      args: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<ModMcpCallResult>;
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
  settingChangeHandlers: Set<
    (
      changed: Record<string, ModSettingValue | undefined>,
    ) => void | Promise<void>
  >;
  botPromptExtenders: Set<
    (bot: ModBotInfo) => string | BotPromptAddition | void
  >;
  threadPromptExtenders: Set<
    (context: ModThreadPromptContext) => string | void
  >;
  tools: Map<string, ModToolDef>;
  rpcHandlers: Map<string, (payload: unknown) => unknown | Promise<unknown>>;
  panels: Map<string, ModPanelDef>;
  railPages: Map<string, ModRailPageDef>;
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

  for (const key of ['prompt', 'projectId', 'threadId'])
    if (raw[key] !== undefined && typeof raw[key] !== 'string')
      throw new Error(`threads.draft: ${key} must be a string.`);

  const {prompt, projectId, threadId} = raw as Partial<ModDraftThreadInput>;
  const text = prompt?.trim();
  if (!text) throw new Error('threads.draft: prompt is required.');
  if (text.length > MAX_DRAFT)
    throw new Error(
      `threads.draft: prompt is longer than ${MAX_DRAFT} characters.`,
    );

  return {
    prompt: text,
    ...(projectId && {projectId}),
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
function wrapModSlotHtml(
  rawHtml: string,
  context: ModRenderContext,
  canOpenBrowserTab: boolean,
): string {
  const safeCtx = JSON.stringify(context).replace(/</g, '\\u003c');
  const injected = `<style id="n8n-werk-mod-theme">html,body{margin:0;padding:0;background:var(--color-canvas,transparent);color:var(--color-ink,inherit);font-family:var(--font-sans,system-ui,sans-serif);font-size:13px;line-height:1.45;}*{box-sizing:border-box;}</style>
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
    opts?: {kind?: 'panel' | 'rail'; slotId?: string},
  ): {kind: 'panel' | 'rail'; slotId: string; title: string} {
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
        ...(item.manifest.icon ? {icon: item.manifest.icon} : {}),
        scope: item.scope,
        ...(item.workspaceId ? {workspaceId: item.workspaceId} : {}),
        ...(item.workspaceName ? {workspaceName: item.workspaceName} : {}),
        folderPath: item.folderPath,
        groupId: rec?.groupId ?? DEFAULT_GROUP_ID,
        enabled,
        approved,
        status,
        ...(error ? {error} : {}),
        errorCount,
        permissions: item.manifest.permissions ?? [],
        ...(item.manifest.mcp ? {mcp: item.manifest.mcp} : {}),
        settings: resolveModSettings(
          item.manifest.settings,
          this.store.allSettings(item.id),
        ),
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
        files: item.files,
      });
    }

    mods.sort((a, b) => a.name.localeCompare(b.name));

    return {
      mods,
      groups: this.store.groups,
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
  ): ModsView {
    const item = this.discovered.get(modId);
    if (!item) throw new Error(`Mod "${modId}" not found.`);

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
        changed[key] = spec.default;
      } else {
        const clean = validateSettingValue(spec, raw);
        validated[key] = clean;
        changed[key] = clean;
      }
    }

    if (Object.keys(validated).length > 0) {
      this.store.setSettings(modId, validated);
      const active = this.active.get(modId);

      if (active && !this.store.paused) {
        const snapshot = {...changed};

        for (const fn of active.settingChangeHandlers) {
          this.runSafe(modId, active, fn, () => fn(snapshot));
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

  /** Returns deferred ToolNamespaces for all active mods that registered agent tools. */
  toolNamespaces(context: {
    threadId: string;
    projectId: string;
    isBot: boolean;
  }): ToolNamespace[] {
    if (this.store.paused) return [];

    const namespaces: ToolNamespace[] = [];

    for (const [modId, active] of this.active) {
      if (active.tools.size === 0) continue;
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
                      projectId: context.projectId,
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
  threadPromptAdditions(context: ModThreadPromptContext): string[] {
    if (this.store.paused) return [];

    const sections: string[] = [];

    for (const [modId, active] of this.active) {
      if (active.threadPromptExtenders.size === 0) continue;
      const modName = this.discovered.get(modId)?.manifest.name ?? modId;

      for (const fn of active.threadPromptExtenders) {
        try {
          const result = fn(context);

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
    const panels: ModPanelContribution[] = [];
    const railPages: ModRailContribution[] = [];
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

      const modName = this.discovered.get(modId)?.manifest.name ?? modId;

      for (const panel of active.panels.values()) {
        panels.push({
          id: panel.id,
          modId,
          modName,
          title: panel.title,
          icon: panel.icon,
          badge: panel.badge,
          order: panel.order,
          mode: panel.render ? 'view' : 'html',
          when: panel.when ?? 'always',
          version: active.version,
        });
      }

      for (const page of active.railPages.values()) {
        railPages.push({
          id: page.id,
          modId,
          modName,
          title: page.title,
          icon: page.icon,
          badge: page.badge,
          order: page.order,
          mode: page.render ? 'view' : 'html',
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
          icon: cmd.icon,
          group: cmd.group,
        });
      }

      for (const [threadId, byId] of active.threadBadges) {
        for (const [badgeId, badge] of byId) {
          threadBadges.push({
            id: badgeId,
            modId,
            threadId,
            label: badge.label,
            icon: badge.icon,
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
            icon: menu.icon,
          });
        }
      }

      for (const [pillId, pill] of active.statusPills) {
        statusPills.push({
          id: pillId,
          modId,
          modName,
          slot: pill.slot,
          label: pill.label,
          detail: pill.detail,
          icon: pill.icon,
          tone: pill.tone ?? 'neutral',
          rpcMethod: pill.rpcMethod,
          rpcPayload: pill.rpcPayload,
        });
      }

      for (const [bannerId, banner] of active.composerBanners) {
        composerBanners.push({
          ...banner,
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
      panels,
      railPages,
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
    opts?: {diagnostic?: boolean},
  ): Promise<ModUiRenderResult> {
    const active = this.active.get(input.modId);
    const item = this.discovered.get(input.modId);

    if (!active || !item) {
      throw new Error(`Mod "${input.modId}" is not active.`);
    }

    const def =
      input.kind === 'panel'
        ? active.panels.get(input.slotId)
        : active.railPages.get(input.slotId);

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
        this.renderSlot(input, item, def, active.canOpenBrowserTab, diagnostic),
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
    def: ModPanelDef | ModRailPageDef,
    canOpenBrowserTab: boolean,
    diagnostic = false,
  ): Promise<ModUiRenderResult> {
    const context: ModRenderContext = input.context ?? {};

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

          const wrapped = wrapModSlotHtml(out.html, context, canOpenBrowserTab);

          const pinKey = diagnostic
            ? undefined
            : `mod:${input.modId}:${input.kind}:${input.slotId}:${input.context?.threadId ?? ''}`;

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

      const wrapped = wrapModSlotHtml(raw, context, canOpenBrowserTab);

      const pinKey = diagnostic
        ? undefined
        : `mod:${input.modId}:${input.kind}:${input.slotId}:${input.context?.threadId ?? ''}`;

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
      const wrapped = wrapModSlotHtml(raw, context, canOpenBrowserTab);

      const pinKey = diagnostic
        ? undefined
        : `mod:${input.modId}:${input.kind}:${input.slotId}:${input.context?.threadId ?? ''}`;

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

    const context: ModRenderContext = input.context ?? {};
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
  ): Promise<unknown> {
    const active = this.active.get(modId);
    if (!active) throw new Error(`Mod "${modId}" is not active.`);

    const handler = active.rpcHandlers.get(method);

    if (!handler) {
      throw new Error(`Mod "${modId}" has no RPC method "${method}".`);
    }

    return this.answer(modId, active, `rpc:${method}`, () => handler(payload));
  }

  /** Forwards a live thread CoreEvent to every active mod subscribed to `onThreadEvent`. */
  onThreadEvent(threadId: string, event: CoreEvent): void {
    if (this.store.paused) return;

    for (const [modId, active] of this.active) {
      for (const fn of active.threadEventHandlers) {
        this.runSafe(modId, active, fn, () => fn(threadId, event));
      }
    }
  }

  /** Notifies active mods when a thread's turn finishes. */
  onTurnFinished(threadId: string): void {
    if (this.store.paused) return;

    for (const [modId, active] of this.active) {
      for (const fn of active.turnFinishedHandlers) {
        this.runSafe(modId, active, fn, () => fn(threadId));
      }
    }
  }

  /** Notifies active mods when a bot is created, updated, removed, or delegates work. */
  onBotEvent(event: BotModEvent): void {
    if (this.store.paused) return;

    for (const [modId, active] of this.active) {
      for (const fn of active.botEventHandlers) {
        this.runSafe(modId, active, fn, () => fn(event));
      }
    }
  }

  /** Notifies active mods when any MCP server's connection or sign-in status changes. */
  onMcpChanged(): void {
    if (this.store.paused) return;

    for (const [modId, active] of this.active) {
      for (const fn of active.mcpChangeHandlers) {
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
      },
      secrets: {
        get: key => this.store.getSecret(modId, key),
        has: key => this.store.hasSecret(modId, key),
      },
      settings: (() => {
        const specs = item.manifest.settings ?? [];
        const byKey = new Map(specs.map(spec => [spec.key, spec]));

        return {
          get: <T extends ModSettingValue = ModSettingValue>(
            key: string,
          ): T | undefined => {
            const spec = byKey.get(key);
            if (!spec) return undefined;

            if (this.store.hasSetting(modId, key)) {
              return this.store.getSetting(modId, key) as T | undefined;
            }

            return spec.default as T | undefined;
          },
          all: () => {
            const out: Record<string, ModSettingValue | undefined> = {};

            for (const spec of specs) {
              out[spec.key] = this.store.hasSetting(modId, spec.key)
                ? this.store.getSetting(modId, spec.key)
                : spec.default;
            }

            return out;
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
        projects: () => {
          requirePerm('workspace.read');

          return this.deps.projects?.() ?? [];
        },
        threads: projectId => {
          requirePerm('workspace.read');

          return this.deps.threads?.(projectId) ?? [];
        },
      },
      mcp: (() => {
        const declared = item.manifest.mcp ?? {};

        const isToolAllowed = (allowed: readonly string[], tool: string) =>
          allowed.includes('*') || allowed.includes(tool);

        const serverStatus = (server: string): ModMcpServerStatus => {
          const allowed = declared[server];

          if (!allowed) {
            throw new Error(
              `Mod "${modId}" must declare "${server}" in mod.json "mcp" to access it.`,
            );
          }

          const raw: ModMcpServerStatus = this.deps.mcp
            ? this.deps.mcp.server(server)
            : {
                name: server,
                state: 'not-configured',
                signedIn: false,
                tools: [],
              };

          return {
            ...raw,
            tools: raw.tools.filter(
              t => t.readOnly && isToolAllowed(allowed, t.name),
            ),
          };
        };

        return {
          servers: () => {
            requirePerm('mcp.read');

            return Object.keys(declared).map(server => serverStatus(server));
          },
          status: (server: string) => {
            requirePerm('mcp.read');

            if (typeof server !== 'string' || !server) {
              throw new Error('mcp.status: server name is required.');
            }

            return serverStatus(server);
          },
          call: async (
            server: string,
            tool: string,
            args?: Record<string, unknown>,
            options?: ModMcpCallOptions,
          ): Promise<ModMcpCallResult> => {
            requirePerm('mcp.read');

            if (typeof server !== 'string' || !server) {
              throw new Error('mcp.call: server name is required.');
            }

            if (typeof tool !== 'string' || !tool) {
              throw new Error('mcp.call: tool name is required.');
            }

            if (
              args !== undefined &&
              (typeof args !== 'object' || args === null || Array.isArray(args))
            ) {
              throw new Error('mcp.call: args must be an object.');
            }

            const allowed = declared[server];

            if (!allowed) {
              throw new Error(
                `Mod "${modId}" must declare "${server}" in mod.json "mcp" to call it.`,
              );
            }

            if (!isToolAllowed(allowed, tool)) {
              throw new Error(
                `Mod "${modId}" must declare "${server}/${tool}" in mod.json "mcp" to call it.`,
              );
            }

            if (!this.deps.mcp) {
              return {
                ok: false,
                text: '',
                error: 'MCP is not available in this host.',
              };
            }

            const controller = new AbortController();
            const rawTimeout = options?.timeoutMs;
            const timeoutMs =
              typeof rawTimeout === 'number' &&
              Number.isFinite(rawTimeout) &&
              rawTimeout > 0
                ? Math.min(rawTimeout, 120_000)
                : ACTION_TIMEOUT_MS;

            const timer = setTimeout(
              () =>
                controller.abort(
                  new Error(
                    `MCP call ${server}/${tool} timed out after ${timeoutMs}ms.`,
                  ),
                ),
              timeoutMs,
            );

            timer.unref?.();

            const onCallerAbort = () =>
              controller.abort(options?.signal?.reason);

            const callerSignal = options?.signal;

            if (callerSignal) {
              if (callerSignal.aborted) {
                controller.abort(callerSignal.reason);
              } else {
                callerSignal.addEventListener('abort', onCallerAbort, {
                  once: true,
                });
              }
            }

            const onStop = () =>
              controller.abort(new Error(`Mod "${modId}" stopped.`));

            active.running.add(onStop);

            try {
              return await this.deps.mcp.call(
                server,
                tool,
                args ?? {},
                controller.signal,
              );
            } finally {
              clearTimeout(timer);
              active.running.delete(onStop);
              callerSignal?.removeEventListener('abort', onCallerAbort);
            }
          },
          onChange: (fn: () => void | Promise<void>) => {
            requirePerm('mcp.read');
            active.mcpChangeHandlers.add(fn);

            return () => active.mcpChangeHandlers.delete(fn);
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
        settingChangeHandlers: new Set(),
        botPromptExtenders: new Set(),
        threadPromptExtenders: new Set(),
        tools: new Map(),
        rpcHandlers: new Map(),
        panels: new Map(),
        railPages: new Map(),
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
    active.settingChangeHandlers.clear();
    active.botPromptExtenders.clear();
    const hadTools =
      active.tools.size > 0 || active.threadPromptExtenders.size > 0;

    active.threadPromptExtenders.clear();
    active.tools.clear();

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
