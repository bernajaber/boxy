import {
  type ChildProcess,
  execFile,
  execFileSync,
  spawn,
} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir, userInfo} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {PassThrough, Readable} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';

import {
  type ClaudeCliProblem,
  claudeCliCode,
} from '@n8n-werk/protocol/host-api/claude-cli-problems';
import {HostError} from '@n8n-werk/protocol/host-api/errors';
import {z} from 'zod';

import {MODEL_SILENCE_TIMEOUT_MS} from '../../../control/loop/model-retry.ts';
import {modelWait} from '../../../control/loop/model-wait.ts';
import type {Catalog, CatalogModel} from '../catalog.ts';

/**
 * A Claude Code failure: `message` says what happened and what to do; `detail` keeps what Claude Code itself printed
 * (exit code, its last output), for logs and a "Details" disclosure rather than the message.
 */
export class ClaudeCliError extends HostError {
  readonly problem: ClaudeCliProblem;

  constructor(problem: ClaudeCliProblem, message: string, detail?: string) {
    super(message, {code: claudeCliCode(problem), detail});
    this.problem = problem;
  }
}

/** What a failed `claude auth login` printed, trimmed for a log line or a Details box. */
function loginDetail(code: number | null, output: string): string {
  const tail = output.trim().slice(-2000);

  return [`claude auth login exited with code ${code ?? 'unknown'}`, tail]
    .filter(Boolean)
    .join('\n');
}

export function claudeInstallHint(
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === 'win32'
    ? 'Boxy could not find Claude Code on this computer. Install it in PowerShell with Anthropic’s installer: `irm https://claude.ai/install.ps1 | iex`. Then run `claude auth login` and connect again.'
    : 'Boxy could not find Claude Code on this computer. Install it with Anthropic’s installer: `curl -fsSL https://claude.ai/install.sh | bash`. Then run `claude auth login` and connect again.';
}

const LOGIN_HINT =
  'Claude Code is not signed in to a Claude plan. Run `claude auth login`, then connect again.';

const MINIMUM_VERSION = [2, 1, 280] as const;
const TOOL_PREFIX = 'mcp__loop__';

const POSIX_HOME_PREFIXES = [
  '.local/bin',
  '.claude/local',
  'bin',
  '.npm-global/bin',
  '.bun/bin',
  '.volta/bin',
  'Library/pnpm',
  'Library/pnpm/bin',
  '.local/share/pnpm',
  '.local/share/pnpm/bin',
  '.nvm/versions/node/*/bin',
  '.local/share/fnm/node-versions/*/installation/bin',
  'Library/Application Support/fnm/node-versions/*/installation/bin',
  '.local/share/mise/installs/node/*/bin',
  '.asdf/installs/nodejs/*/bin',
];

const WINDOWS_HOME_PREFIXES = [
  '.local/bin',
  '.claude/local',
  'bin',
  '.bun/bin',
  '.volta/bin',
  'scoop/shims',
  'AppData/Roaming/npm',
  'AppData/Local/pnpm',
  'AppData/Local/pnpm/bin',
  'AppData/Local/Microsoft/WinGet/Links',
  'AppData/Roaming/nvm/*',
  'AppData/Roaming/fnm/node-versions/*/installation',
  'AppData/Local/fnm/node-versions/*/installation',
  'AppData/Local/mise/installs/node/*',
];

const SYSTEM_PREFIXES = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/home/linuxbrew/.linuxbrew/bin',
];

const METERED_AUTH = new Set(['api_key', 'api_key_helper', 'third_party']);
const PLAN_AUTH = new Set(['claude.ai', 'oauth_token', 'oauth']);
const MAX_RELAY_BODY_BYTES = 64 * 1024 * 1024;
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const SESSION_VERIFY_TIMEOUT_MS = 20_000;
const CLI_CACHE_TTL_MS = 60_000;
const ACCOUNT_CACHE_TTL_MS = 30_000;

const AUTH_FAILURE_TEXT =
  /failed to authenticate|oauth(?: session)? expired|oauth access token is invalid|authentication_error|authentication_failed|invalid_grant|invalid_token|not logged in|please run \/login/i;

const NATIVE_ERROR_STATUS: Record<string, number> = {
  authentication_failed: 401,
  rate_limit: 429,
  billing_error: 402,
  overloaded: 529,
  server_error: 503,
  model_not_found: 404,
};

export const claudeCliAuthSchema = z.object({
  type: z.literal('claude_cli'),
  accountId: z.string().min(1).max(1000),
  email: z.string().trim().max(320).optional(),
  plan: z.string().trim().max(100).optional(),
  configDir: z.string().trim().max(2000).optional(),
  checkedAt: z.number().int().optional(),
});

export type ClaudeCliAuth = z.infer<typeof claudeCliAuthSchema>;

export function parseClaudeCliAuth(value: unknown): ClaudeCliAuth {
  const parsed = claudeCliAuthSchema.safeParse(value);

  if (!parsed.success) {
    throw new Error('Reconnect your Claude subscription in Settings → Models.');
  }

  return parsed.data;
}

const authStatusSchema = z.object({
  loggedIn: z.boolean().optional(),
  authMethod: z.string().optional(),
  apiProvider: z.string().optional(),
  email: z.string().trim().max(320).optional(),
  orgId: z.string().trim().max(200).optional(),
  subscriptionType: z.string().trim().max(100).optional(),
});

type AuthStatus = z.infer<typeof authStatusSchema>;

const versionCache = new Map<string, number[] | undefined>();
let resolvedCliCache:
  | {command: string | undefined; checkedAt: number}
  | undefined;

const accountCheckCache = new Map<string, number>();

function cliVersionKey(command: string): string | undefined {
  try {
    const stat = statSync(command);

    return `${command}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return undefined;
  }
}

function cliVersion(command: string): number[] | undefined {
  const key = cliVersionKey(command);
  if (!key) return undefined;

  if (!versionCache.has(key)) {
    let version: number[] | undefined;

    try {
      const invocation = claudeInvocation(command, process.platform, [
        '--version',
      ]);

      const out = execFileSync(invocation.file, invocation.args, {
        env: launchEnv(invocation, claudeChildEnv()),
        timeout: 8000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        ...(invocation.verbatim ? {windowsVerbatimArguments: true} : {}),
      }) as string;

      const match = /(\d+)\.(\d+)\.(\d+)/.exec(out);
      version = match ? match.slice(1, 4).map(Number) : undefined;
    } catch {}

    versionCache.set(key, version);
  }

  return versionCache.get(key);
}

async function cliVersionAsync(
  command: string,
  signal?: AbortSignal,
): Promise<number[] | undefined> {
  const key = cliVersionKey(command);
  if (!key) return undefined;
  if (versionCache.has(key)) return versionCache.get(key);

  let version: number[] | undefined;

  try {
    const {stdout} = await runClaude(
      command,
      ['--version'],
      claudeChildEnv(),
      8000,
      signal,
    );

    const match = /(\d+)\.(\d+)\.(\d+)/.exec(stdout);
    version = match ? match.slice(1, 4).map(Number) : undefined;
  } catch {
    return undefined;
  }

  if (version !== undefined && !signal?.aborted) {
    versionCache.set(key, version);
  }

  return version;
}

function atLeast(version: number[], floor: readonly number[]): boolean {
  for (let index = 0; index < floor.length; index++) {
    const current = version[index] ?? 0;
    if (current !== floor[index]) return current > floor[index]!;
  }

  return true;
}

function executable(
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    accessSync(
      candidate,
      platform === 'win32' ? constants.R_OK : constants.X_OK,
    );

    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function shebang(path: string): string | undefined {
  try {
    const fd = openSync(path, 'r');

    try {
      const head = Buffer.alloc(128);
      const read = readSync(fd, head, 0, head.length, 0);
      const line = head.subarray(0, read).toString('utf8').split('\n')[0]!;

      return line.startsWith('#!') ? line : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

const NODE_SHEBANG = /^#!.*\bnode(?:js|\d+(?:\.\d+)*)?\b/;

interface ClaudeInvocation {
  file: string;
  args: string[];
  /** Pass `windowsVerbatimArguments: true` when invoking `cmd.exe /d /s /c`. */
  verbatim?: boolean;
}

/** Quotes a single argument for `cmd.exe /d /s /c "..."` with `windowsVerbatimArguments: true`. */
function quoteWinCmdArg(arg: string, forceQuote = false): string {
  if (arg.length === 0) return '""';
  if (!forceQuote && !/[\s"&|<>^()%!]/.test(arg)) return arg;

  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');

  return `"${escaped}"`;
}

export function claudeInvocation(
  command: string,
  platform: NodeJS.Platform = process.platform,
  extraArgs: readonly string[] = [],
): ClaudeInvocation {
  if (platform !== 'win32') {
    return NODE_SHEBANG.test(shebang(command) ?? '')
      ? {file: process.execPath, args: [command, ...extraArgs]}
      : {file: command, args: [...extraArgs]};
  }

  let target = command;

  if (/\.(cmd|bat)$/i.test(command)) {
    try {
      const match = [
        ...readFileSync(command, 'utf8').matchAll(
          /"%(?:~dp0|dp0%)\\?([^"]+)"/g,
        ),
      ].at(-1);

      if (match)
        target = join(dirname(command), match[1]!.replaceAll('\\', '/'));
    } catch {}
  }

  if (NODE_SHEBANG.test(shebang(target) ?? '')) {
    return {file: process.execPath, args: [target, ...extraArgs]};
  }

  if (/\.(cmd|bat)$/i.test(target)) {
    const cmdLine = [
      quoteWinCmdArg(target, true),
      ...extraArgs.map(arg => quoteWinCmdArg(arg)),
    ].join(' ');

    return {
      file: process.env.ComSpec || process.env.COMSPEC || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      verbatim: true,
    };
  }

  return {file: target, args: [...extraArgs]};
}

function launchEnv(
  invocation: {file: string},
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return invocation.file === process.execPath
    ? {...env, ELECTRON_RUN_AS_NODE: '1'}
    : env;
}

function claudeSpawn(
  command: string,
  args: string[],
  options: Parameters<typeof spawn>[2],
): ChildProcess {
  const invocation = claudeInvocation(command, process.platform, args);

  return spawn(invocation.file, invocation.args, {
    ...options,
    env: launchEnv(invocation, options.env),
    ...(invocation.verbatim ? {windowsVerbatimArguments: true} : {}),
  });
}

function expandFolders(base: string, pattern: string): string[] {
  const star = pattern.indexOf('*');
  if (star === -1) return [pattern ? join(base, pattern) : base];
  const before = pattern.slice(0, star).replace(/[\\/]+$/, '');
  const after = pattern.slice(star + 1).replace(/^[\\/]+/, '');
  const parent = before ? join(base, before) : base;

  try {
    return readdirSync(parent)
      .sort((a, b) => b.localeCompare(a, 'en', {numeric: true}))
      .map(name => (after ? join(parent, name, after) : join(parent, name)));
  } catch {
    return [];
  }
}

function envManagedPrefixes(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  const folders: string[] = [];

  const add = (base: string | undefined, pattern = '') => {
    const trimmed = base?.trim();
    if (trimmed) folders.push(...expandFolders(trimmed, pattern));
  };

  add(env.PNPM_HOME);
  add(env.PNPM_HOME, 'bin');

  if (platform === 'win32') {
    add(env.APPDATA, 'npm');
    add(env.LOCALAPPDATA, 'pnpm');
    add(env.LOCALAPPDATA, 'pnpm/bin');
    add(env.LOCALAPPDATA, 'Microsoft/WinGet/Links');
    add(env.SCOOP, 'shims');
    add(env.ProgramData ?? env.PROGRAMDATA, 'chocolatey/bin');
    add(env.NVM_HOME, '*');
    add(env.FNM_DIR, 'node-versions/*/installation');
    add(env.APPDATA, 'fnm/node-versions/*/installation');
    add(env.LOCALAPPDATA, 'fnm/node-versions/*/installation');
    add(env.MISE_DATA_DIR, 'installs/node/*');
    add(env.LOCALAPPDATA, 'mise/installs/node/*');
  } else {
    add(env.NVM_DIR, 'versions/node/*/bin');
    add(env.FNM_DIR, 'node-versions/*/installation/bin');
    add(env.XDG_DATA_HOME, 'pnpm');
    add(env.XDG_DATA_HOME, 'pnpm/bin');
    add(env.XDG_DATA_HOME, 'fnm/node-versions/*/installation/bin');
    add(env.MISE_DATA_DIR, 'installs/node/*/bin');
    add(env.XDG_DATA_HOME, 'mise/installs/node/*/bin');
    add(env.ASDF_DATA_DIR, 'installs/nodejs/*/bin');
  }

  return folders;
}

function candidateClaudePaths(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  const home = env.HOME ?? env.USERPROFILE;
  const homeList =
    platform === 'win32' ? WINDOWS_HOME_PREFIXES : POSIX_HOME_PREFIXES;

  const pathSep = platform === 'win32' ? ';' : ':';
  const rawPath =
    platform === 'win32' ? (env.PATH ?? env.Path ?? '') : (env.PATH ?? '');

  const prefixes = [
    ...new Set([
      ...rawPath.split(pathSep).filter(Boolean),
      ...envManagedPrefixes(env, platform),
      ...(home ? homeList.flatMap(prefix => expandFolders(home, prefix)) : []),
      ...(platform === 'win32' ? [] : SYSTEM_PREFIXES),
    ]),
  ];

  const names =
    platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude'];

  const candidates: string[] = [];

  for (const prefix of prefixes) {
    for (const name of names) {
      const candidate = join(prefix, name);
      if (executable(candidate, platform)) candidates.push(candidate);
    }
  }

  return candidates;
}

export function resolveClaudeCli(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const override = (env.WERK_CLAUDE_PATH ?? env.LOOP_CLAUDE_PATH)?.trim();
  if (override) return executable(override, platform) ? override : undefined;

  let fallback: string | undefined;

  for (const candidate of candidateClaudePaths(env, platform)) {
    const version = cliVersion(candidate);
    if (version && atLeast(version, MINIMUM_VERSION)) return candidate;
    fallback ??= candidate;
  }

  return fallback;
}

async function resolveClaudeCliAsync(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const override = (env.WERK_CLAUDE_PATH ?? env.LOOP_CLAUDE_PATH)?.trim();
  if (override) return executable(override, platform) ? override : undefined;

  const useCache = env === process.env && platform === process.platform;

  if (
    useCache &&
    resolvedCliCache &&
    Date.now() - resolvedCliCache.checkedAt < CLI_CACHE_TTL_MS &&
    (!resolvedCliCache.command || executable(resolvedCliCache.command))
  ) {
    return resolvedCliCache.command;
  }

  let fallback: string | undefined;

  for (const candidate of candidateClaudePaths(env, platform)) {
    if (signal?.aborted) return undefined;
    const version = await cliVersionAsync(candidate, signal);

    if (version && atLeast(version, MINIMUM_VERSION)) {
      if (useCache) {
        resolvedCliCache = {command: candidate, checkedAt: Date.now()};
      }

      return candidate;
    }

    fallback ??= candidate;
  }

  if (useCache && fallback) {
    resolvedCliCache = {command: fallback, checkedAt: Date.now()};
  }

  return fallback;
}

const CLAUDE_ENV_DENYLIST = new Set([
  'DATABASE_URL',
  // Boxy's own database URLs, under the names it reads (ROKURA_* is already dropped by prefix).
  'N8N_WERK_LOCAL_PG_URL',
  'N8N_LOOP_LOCAL_PG_URL',
  'N8N_WERK_DATABASE_URL',
  'N8N_LOOP_DATABASE_URL',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_EXTRA_BODY',
  'CLAUDE_CODE_EFFORT_LEVEL',
  'CLAUDE_CODE_SIMPLE',
  'MCP_TOOL_TIMEOUT',
  'CLAUDE_CONFIG_DIR',
]);

export function claudeChildEnv(configDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {...process.env};

  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();

    if (
      upper.startsWith('LOOP_') ||
      upper.startsWith('ROKURA_') ||
      CLAUDE_ENV_DENYLIST.has(upper) ||
      /(?:_API_KEY|_SECRET|_TOKEN|_PASSWORD|_ACCESS_KEY)$/i.test(key)
    ) {
      delete env[key];
    }
  }

  const identity = userInfo().username;

  if (identity) {
    env.USER ??= identity;
    env.LOGNAME ??= identity;
    if (process.platform === 'win32') env.USERNAME ??= identity;
  }

  const home = env.HOME ?? env.USERPROFILE;
  const raw = configDir?.trim();
  const selected =
    raw && home && raw.startsWith('~/') ? join(home, raw.slice(2)) : raw;

  if (selected && (!home || resolve(selected) !== resolve(home, '.claude'))) {
    env.CLAUDE_CONFIG_DIR = selected;
  }

  Object.assign(env, {
    CLAUDE_CODE_ENTRYPOINT: 'n8n-werk',
    CLAUDE_CODE_DISABLE_ARTIFACT: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
    CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 'off',
    CLAUDE_CODE_POLISHED_DEWDROP: 'drop',
    CLAUDE_CODE_MAX_RETRIES: '0',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_FEEDBACK_COMMAND: '1',
    DISABLE_AUTO_COMPACT: '1',
    DISABLE_COMPACT: '1',
    ENABLE_TOOL_SEARCH: 'false',
  });

  return env;
}

function runClaude(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeout: number,
  signal?: AbortSignal,
  cwd?: string,
): Promise<{
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
}> {
  if (signal?.aborted) {
    return Promise.reject(new Error('Request was aborted'));
  }

  return new Promise((resolve, reject) => {
    const invocation = claudeInvocation(command, process.platform, args);
    const child = execFile(
      invocation.file,
      invocation.args,
      {
        ...(cwd ? {cwd} : {}),
        env: launchEnv(invocation, env),
        timeout,
        signal,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        ...(invocation.verbatim ? {windowsVerbatimArguments: true} : {}),
      },
      (error, stdout, stderr) => {
        if (signal?.aborted) {
          reject(new Error('Request was aborted'));

          return;
        }

        if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(error);

          return;
        }

        const timedOut = Boolean(
          error &&
          (error.killed ||
            (error as NodeJS.ErrnoException).code === 'ETIMEDOUT'),
        );

        const exitCode =
          error && typeof (error as {code?: unknown}).code === 'number'
            ? (error as unknown as {code: number}).code
            : error
              ? 1
              : 0;

        resolve({
          stdout: stdout ?? '',
          stderr: stderr ?? '',
          code: exitCode,
          timedOut,
        });
      },
    );

    child.stdin?.end();
  });
}

const TRANSIENT_CLAUDE_STATUS_ERROR =
  /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|temporarily unavailable|timed out|429|500|502|503|504)\b/i;

type ReadAuthStatusResult =
  | {ok: true; status: AuthStatus}
  | {ok: false; transient: boolean};

async function readAuthStatusDetailed(
  command: string,
  configDir?: string,
  signal?: AbortSignal,
): Promise<ReadAuthStatusResult> {
  if (signal?.aborted) return {ok: false, transient: false};

  try {
    const {stdout, stderr, code, timedOut} = await runClaude(
      command,
      ['auth', 'status'],
      claudeChildEnv(configDir),
      8000,
      signal,
    );

    if (timedOut) {
      return {ok: false, transient: true};
    }

    if (stdout.trim().startsWith('{')) {
      try {
        const raw = JSON.parse(stdout) as Record<string, unknown>;

        if (
          raw &&
          typeof raw === 'object' &&
          typeof raw.loggedIn === 'boolean' &&
          raw.is_error !== true &&
          (raw.error === undefined || raw.error === null) &&
          (raw.api_error === undefined || raw.api_error === null)
        ) {
          return {ok: true, status: authStatusSchema.parse(raw)};
        }

        const combinedJson = `${stderr}\n${stdout}`;

        if (AUTH_FAILURE_TEXT.test(combinedJson)) {
          return {ok: false, transient: false};
        }

        return {
          ok: false,
          transient: TRANSIENT_CLAUDE_STATUS_ERROR.test(combinedJson),
        };
      } catch {
        return {ok: false, transient: false};
      }
    }

    if (code === 0) return {ok: false, transient: false};
    const combined = `${stderr}\n${stdout}`;

    if (AUTH_FAILURE_TEXT.test(combined)) {
      return {ok: false, transient: false};
    }

    return {ok: false, transient: TRANSIENT_CLAUDE_STATUS_ERROR.test(combined)};
  } catch (err) {
    if (signal?.aborted) return {ok: false, transient: false};
    const code = (err as NodeJS.ErrnoException | undefined)?.code;

    if (code === 'ENOENT' || code === 'EACCES') {
      return {ok: false, transient: false};
    }

    const message = err instanceof Error ? err.message : String(err);

    return {
      ok: false,
      transient:
        code === 'ETIMEDOUT' ||
        code === 'ECONNRESET' ||
        TRANSIENT_CLAUDE_STATUS_ERROR.test(message),
    };
  }
}

async function readAuthStatus(
  command: string,
  configDir?: string,
  signal?: AbortSignal,
): Promise<AuthStatus | undefined> {
  const result = await readAuthStatusDetailed(command, configDir, signal);

  return result.ok ? result.status : undefined;
}

interface VerifyJsonResult {
  is_error?: boolean;
  api_error_status?: number | null;
  api_error_type?: string;
  api_error?: string;
  error?: string;
  result?: string;
}

function parseVerifyResult(stdout: string): VerifyJsonResult | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;

      if (typeof parsed === 'object' && parsed !== null) {
        return parsed as VerifyJsonResult;
      }
    } catch {}
  }

  const lines = trimmed.split(/\r?\n/);

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim() ?? '';
    if (!line.startsWith('{')) continue;

    try {
      const parsed = JSON.parse(line) as unknown;

      if (typeof parsed === 'object' && parsed !== null) {
        return parsed as VerifyJsonResult;
      }
    } catch {}
  }

  return undefined;
}

type SessionVerification =
  | {ok: true}
  | {ok: false; authFailure: boolean; detail?: string};

function isAuthFailureResult(
  parsed: VerifyJsonResult | undefined,
  combined: string,
): boolean {
  return (
    parsed?.api_error_status === 401 ||
    parsed?.api_error_status === 403 ||
    parsed?.api_error_type === 'authentication_error' ||
    parsed?.api_error === 'authentication_failed' ||
    parsed?.api_error === 'no_credential' ||
    parsed?.error === 'authentication_failed' ||
    AUTH_FAILURE_TEXT.test(combined)
  );
}

function classifyVerifyResult(
  code: number | null,
  stdout: string,
  stderr: string,
): SessionVerification {
  const parsed = parseVerifyResult(stdout);
  const rawDetail = parsed?.result || stderr.trim() || stdout.trim();
  const detail = rawDetail.slice(-2000);
  const combined = [parsed?.result, stderr.trim(), stdout.trim()]
    .filter(Boolean)
    .join('\n');

  if (isAuthFailureResult(parsed, combined)) {
    return {ok: false, authFailure: true, ...(detail ? {detail} : {})};
  }

  if (code === 0 && parsed?.is_error !== true) {
    return {ok: true};
  }

  // A 404, 429, or 5xx upstream response means the OAuth session itself was not rejected.
  const status = parsed?.api_error_status;

  if (
    typeof status === 'number' &&
    (status === 404 || status === 429 || status >= 500)
  ) {
    return {ok: true};
  }

  return {ok: false, authFailure: false, ...(detail ? {detail} : {})};
}

/**
 * Verifies that Claude Code's local OAuth session is actually usable (or
 * refreshable) rather than a stale/expired keychain entry reported by
 * `claude auth status`.
 */
async function verifyPlanSession(
  command: string,
  configDir: string | undefined,
  signal?: AbortSignal,
): Promise<SessionVerification> {
  if (signal?.aborted) {
    throw new Error('Claude sign-in was canceled.');
  }

  const env = claudeChildEnv(configDir);
  env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = '16';

  try {
    const {stdout, stderr, code} = await runClaude(
      command,
      [
        '-p',
        '--model',
        'haiku',
        '--output-format',
        'json',
        '--tools',
        '',
        '--setting-sources',
        '',
        '--strict-mcp-config',
        '--mcp-config',
        '{"mcpServers":{}}',
        '--disable-slash-commands',
        '--max-turns',
        '1',
        '--permission-mode',
        'dontAsk',
        '--no-session-persistence',
        'Reply with OK.',
      ],
      env,
      SESSION_VERIFY_TIMEOUT_MS,
      signal,
      turnCwd(),
    );

    if (signal?.aborted) {
      throw new Error('Claude sign-in was canceled.');
    }

    return classifyVerifyResult(code, stdout, stderr);
  } catch (error) {
    if (signal?.aborted) {
      throw new Error('Claude sign-in was canceled.');
    }

    return {
      ok: false,
      authFailure: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

function isPlanAuthStatus(status: AuthStatus): boolean {
  if (status.loggedIn !== true) return false;
  if (METERED_AUTH.has(status.authMethod ?? '')) return false;
  if (status.apiProvider && status.apiProvider !== 'firstParty') return false;

  return Boolean(
    (status.authMethod && PLAN_AUTH.has(status.authMethod)) ||
    status.subscriptionType,
  );
}

function planCredential(
  status: AuthStatus,
  configDir?: string,
  remote = false,
): ClaudeCliAuth {
  if (status.loggedIn !== true) {
    throw new ClaudeCliError(
      'signed-out',
      remote
        ? 'Claude Code is not signed in to a Claude plan. Run `claude auth login` where Boxy runs, then connect again.'
        : LOGIN_HINT,
    );
  }

  if (!isPlanAuthStatus(status)) {
    throw new ClaudeCliError(
      'api-key',
      'Claude Code is signed in with an API key or cloud backend, which bills API usage instead of a Claude plan. Run `claude auth login` with your Claude account, then connect again.',
      `auth method: ${status.authMethod ?? 'unknown'}${status.apiProvider ? `, provider: ${status.apiProvider}` : ''}`,
    );
  }

  const identity = status.email ?? status.orgId ?? 'claude-code';

  return {
    type: 'claude_cli',
    accountId: createHash('sha256').update(identity).digest('hex').slice(0, 32),
    ...(status.email ? {email: status.email} : {}),
    ...(status.subscriptionType ? {plan: status.subscriptionType} : {}),
    ...(configDir ? {configDir} : {}),
    checkedAt: Date.now(),
  };
}

function clearAccountCheckCache(
  command: string,
  configDir: string | undefined,
): void {
  const prefix = `${command}\0${configDir ?? ''}\0`;

  for (const key of accountCheckCache.keys()) {
    if (key.startsWith(prefix)) accountCheckCache.delete(key);
  }
}

async function verifyAccountIdentity(
  command: string,
  configDir: string | undefined,
  expectedAccountId: string | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const cacheKey = `${command}\0${configDir ?? ''}\0${expectedAccountId ?? ''}`;
  const lastOk = accountCheckCache.get(cacheKey);
  if (lastOk && Date.now() - lastOk < ACCOUNT_CACHE_TTL_MS) return;

  const status = await readAuthStatus(command, configDir, signal);

  if (signal?.aborted) {
    throw new Error('Request was aborted');
  }

  if (!status) {
    throw new ClaudeCliError(
      'no-status',
      'Claude Code did not report its sign-in status. Reconnect your Claude subscription in Settings → Models.',
    );
  }

  const next = planCredential(status, configDir);

  if (expectedAccountId && next.accountId !== expectedAccountId) {
    accountCheckCache.delete(cacheKey);
    throw new ClaudeCliError(
      'wrong-account',
      'Claude Code is signed in to a different account. Reconnect your Claude subscription in Settings → Models.',
    );
  }

  accountCheckCache.set(cacheKey, Date.now());
}

export interface ClaudeCliSessionInfo {
  email?: string;
  plan?: string;
}

/**
 * Checks whether the local Claude Code CLI is already signed in to a Claude plan
 * without launching a browser or saving anything. Returns `null` when the CLI is
 * missing, signed out, or using an API key / third-party backend.
 */
export async function inspectClaudeCliSession(input?: {
  signal?: AbortSignal;
  command?: string;
  configDir?: string;
}): Promise<ClaudeCliSessionInfo | null> {
  const signal = input?.signal;
  if (signal?.aborted) return null;

  const command =
    input?.command ??
    (await resolveClaudeCliAsync(process.env, process.platform, signal));

  if (!command || signal?.aborted) return null;

  const status = await readAuthStatus(command, input?.configDir, signal);
  if (!status || !isPlanAuthStatus(status)) return null;

  return {
    ...(status.email ? {email: status.email} : {}),
    ...(status.subscriptionType ? {plan: status.subscriptionType} : {}),
  };
}

export async function claudeSignIn(input: {
  signal: AbortSignal;
  previous?: ClaudeCliAuth;
  command?: string;
  /**
   * Whether Claude Code may run `claude auth login`, which opens a browser where the host runs. Default true; a host
   * with no screen of its own (a server) passes false, and then only takes a session Claude Code already has there.
   */
  login?: boolean;
}): Promise<ClaudeCliAuth> {
  const login = input.login ?? true;

  if (input.signal.aborted) {
    throw new Error('Claude sign-in was canceled.');
  }

  const command =
    input.command ??
    (await resolveClaudeCliAsync(process.env, process.platform, input.signal));

  if (input.signal.aborted) {
    throw new Error('Claude sign-in was canceled.');
  }

  if (!command) throw new ClaudeCliError('missing', claudeInstallHint());

  await assertMinimumVersion(command, input.signal);

  if (input.signal.aborted) {
    throw new Error('Claude sign-in was canceled.');
  }

  const configDir = input.previous?.configDir;
  const status =
    input.previous && login
      ? undefined
      : await readAuthStatus(command, configDir, input.signal);

  if (input.signal.aborted) {
    throw new Error('Claude sign-in was canceled.');
  }

  if (status && isPlanAuthStatus(status)) {
    const verified = await verifyPlanSession(command, configDir, input.signal);

    if (input.signal.aborted) {
      throw new Error('Claude sign-in was canceled.');
    }

    if (verified.ok) {
      clearAccountCheckCache(command, configDir);

      return planCredential(status, configDir);
    }

    if (!verified.authFailure) {
      throw new ClaudeCliError(
        'login-failed',
        'Could not verify your Claude Code session. Check your connection and try again.',
        verified.detail,
      );
    }

    if (!login) {
      throw new ClaudeCliError(
        'login-failed',
        'Claude Code’s session was rejected. Run `claude auth login` where Boxy runs, then connect again.',
        verified.detail,
      );
    }
  }

  if (!login) {
    // No browser to sign in with here: say why Claude Code's own session can't be used instead.
    if (status) planCredential(status, configDir, true);

    throw new ClaudeCliError(
      'no-status',
      'Claude Code didn’t say whether it’s signed in. Run `claude auth status` where Boxy runs, then connect again.',
    );
  }

  return new Promise<ClaudeCliAuth>((resolve, reject) => {
    if (input.signal.aborted) {
      reject(new Error('Claude sign-in was canceled.'));

      return;
    }

    const child = claudeSpawn(command, ['auth', 'login', '--claudeai'], {
      env: claudeChildEnv(configDir),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });

    let output = '';
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal.removeEventListener('abort', abort);
      fn();
    };

    const watch = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-16_000);
    };

    child.stdout?.on('data', watch);
    child.stderr?.on('data', watch);

    const abort = () => {
      killTree(child);
      finish(() => reject(new Error('Claude sign-in was canceled.')));
    };

    const timer = setTimeout(() => {
      killTree(child);
      finish(() =>
        reject(
          new ClaudeCliError(
            'login-timed-out',
            'Claude sign-in timed out. Try connecting again.',
            loginDetail(null, output),
          ),
        ),
      );
    }, LOGIN_TIMEOUT_MS);

    timer.unref();

    input.signal.addEventListener('abort', abort, {once: true});
    child.on('error', error => {
      finish(() =>
        reject(
          new ClaudeCliError(
            'start-failed',
            `Claude Code could not start: ${error.message}`,
            `${command}: ${error.message}`,
          ),
        ),
      );
    });

    child.on('close', code => {
      clearTimeout(timer);
      if (input.signal.aborted || settled) return;

      if (code !== 0) {
        finish(() =>
          reject(
            new ClaudeCliError(
              'login-failed',
              'Claude sign-in failed. Claude Code stopped before you finished signing in. Try again.',
              loginDetail(code, output),
            ),
          ),
        );

        return;
      }

      void readAuthStatus(command, configDir, input.signal).then(
        next => {
          if (input.signal.aborted || settled) {
            finish(() => reject(new Error('Claude sign-in was canceled.')));

            return;
          }

          if (!next) {
            finish(() =>
              reject(
                new ClaudeCliError(
                  'login-incomplete',
                  'Claude sign-in did not finish. Claude Code closed without saying whether you’re signed in. Try again.',
                  loginDetail(code, output),
                ),
              ),
            );

            return;
          }

          let cred: ClaudeCliAuth;

          try {
            cred = planCredential(next, configDir);
          } catch (error) {
            finish(() => reject(error));

            return;
          }

          clearAccountCheckCache(command, configDir);

          void verifyPlanSession(command, configDir, input.signal).then(
            verified => {
              if (input.signal.aborted || settled) {
                finish(() => reject(new Error('Claude sign-in was canceled.')));

                return;
              }

              if (!verified.ok) {
                const message = verified.authFailure
                  ? 'Claude sign-in finished, but the session was rejected. Run `claude auth login` and try again.'
                  : 'Claude sign-in finished, but we could not verify the session. Check your connection and try again.';

                finish(() =>
                  reject(
                    new ClaudeCliError(
                      'login-failed',
                      message,
                      verified.detail ?? loginDetail(code, output),
                    ),
                  ),
                );

                return;
              }

              finish(() => resolve(cred));
            },
            error => {
              if (input.signal.aborted) {
                finish(() => reject(new Error('Claude sign-in was canceled.')));

                return;
              }

              finish(() => reject(error));
            },
          );
        },
        error => finish(() => reject(error)),
      );
    });
  });
}

async function assertMinimumVersion(
  command: string,
  signal?: AbortSignal,
): Promise<void> {
  const version = await cliVersionAsync(command, signal);

  if (version && !atLeast(version, MINIMUM_VERSION)) {
    throw new ClaudeCliError(
      'outdated',
      `Claude Code ${version.join('.')} is too old. Run \`claude update\`, then connect again.`,
      `found ${version.join('.')}, needs ${MINIMUM_VERSION.join('.')} or later`,
    );
  }
}

const DEFAULT_CLAUDE_REFRESH_RETRY_DELAYS_MS = [250, 750] as const;

export async function claudeCliRefresh(
  credential: ClaudeCliAuth,
  signal?: AbortSignal,
  commandOverride?: string,
): Promise<ClaudeCliAuth> {
  const command =
    commandOverride ??
    (await resolveClaudeCliAsync(process.env, process.platform, signal));

  if (!command) throw new ClaudeCliError('missing', claudeInstallHint());
  await assertMinimumVersion(command, signal);

  let status: AuthStatus | undefined;

  for (
    let attempt = 0;
    attempt <= DEFAULT_CLAUDE_REFRESH_RETRY_DELAYS_MS.length;
    attempt++
  ) {
    const result = await readAuthStatusDetailed(
      command,
      credential.configDir,
      signal,
    );

    if (result.ok) {
      status = result.status;
      break;
    }

    if (!result.transient || signal?.aborted) break;

    const backoffMs = DEFAULT_CLAUDE_REFRESH_RETRY_DELAYS_MS[attempt];
    if (backoffMs === undefined) break;
    await delay(backoffMs, undefined, {signal});
  }

  if (!status) {
    throw new ClaudeCliError(
      'no-status',
      'Claude Code did not report its sign-in status. Try again.',
    );
  }

  const next = planCredential(status, credential.configDir);

  if (next.accountId !== credential.accountId) {
    clearAccountCheckCache(command, credential.configDir);
    throw new ClaudeCliError(
      'wrong-account',
      'Claude Code is signed in to a different account. Reconnect your Claude subscription in Settings → Models.',
    );
  }

  return next;
}

const pickerModelSchema = z.object({
  value: z.string().min(1).max(200),
  resolvedModel: z.string().min(1).max(200).optional(),
  displayName: z.string().max(200).optional(),
  supportsEffort: z.boolean().optional(),
  supportedEffortLevels: z.array(z.string().min(1).max(40)).optional(),
  supportsAdaptiveThinking: z.boolean().optional(),
});

const CLAUDE_CLI_NPM_LATEST_URL =
  'https://registry.npmjs.org/@anthropic-ai/claude-code/latest';

const LATEST_VERSION_TTL_MS = 30 * 60_000;
const LATEST_VERSION_TIMEOUT_MS = 5_000;
const NON_REASONING_EFFORT_LEVELS = new Set(['none', 'minimal', 'off']);
const BARE_MODEL_ALIASES = new Set(['default', 'opus', 'sonnet', 'haiku']);

let latestVersionCache:
  | {version: string | null; checkedAt: number; url: string}
  | undefined;

export interface ClaudeCliVersionInfo {
  installedVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
}

function parseSemver(text: string): number[] | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);

  return match ? match.slice(1, 4).map(Number) : undefined;
}

function isNewerSemver(latest: number[], installed: number[]): boolean {
  for (
    let index = 0;
    index < Math.max(latest.length, installed.length);
    index++
  ) {
    const l = latest[index] ?? 0;
    const i = installed[index] ?? 0;
    if (l !== i) return l > i;
  }

  return false;
}

async function fetchLatestClaudeCliVersion(options?: {
  forceRefresh?: boolean;
  signal?: AbortSignal;
  registryUrl?: string;
}): Promise<string | null> {
  const url = options?.registryUrl ?? CLAUDE_CLI_NPM_LATEST_URL;
  const now = Date.now();

  if (
    !options?.forceRefresh &&
    latestVersionCache &&
    latestVersionCache.url === url &&
    now - latestVersionCache.checkedAt < LATEST_VERSION_TTL_MS
  ) {
    return latestVersionCache.version;
  }

  const timeoutSignal = AbortSignal.timeout(LATEST_VERSION_TIMEOUT_MS);
  const signal = options?.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  try {
    const res = await fetch(url, {
      headers: {accept: 'application/json'},
      signal,
    });

    if (!res.ok) return null;
    const data = (await res.json()) as {version?: unknown};
    const raw = typeof data.version === 'string' ? data.version.trim() : '';
    const parsed = parseSemver(raw);
    const version = parsed ? parsed.join('.') : null;
    latestVersionCache = {version, checkedAt: Date.now(), url};

    return version;
  } catch {
    return null;
  }
}

/**
 * Checks the installed local Claude Code CLI version against the latest published npm release.
 * Returns `null` when the Claude Code CLI binary is not installed.
 */
export async function claudeCliVersionInfo(options?: {
  command?: string;
  forceRefresh?: boolean;
  signal?: AbortSignal;
  registryUrl?: string;
}): Promise<ClaudeCliVersionInfo | null> {
  const command =
    options?.command ??
    (await resolveClaudeCliAsync(
      process.env,
      process.platform,
      options?.signal,
    ));

  if (!command || options?.signal?.aborted) return null;

  const [installedParts, latestVersion] = await Promise.all([
    cliVersionAsync(command, options?.signal),
    fetchLatestClaudeCliVersion(options),
  ]);

  const installedVersion = installedParts ? installedParts.join('.') : null;
  const latestParts = latestVersion ? parseSemver(latestVersion) : undefined;
  const updateAvailable = Boolean(
    installedParts && latestParts && isNewerSemver(latestParts, installedParts),
  );

  return {
    installedVersion,
    latestVersion,
    updateAvailable,
  };
}

/**
 * Runs `claude update` on the local Claude Code CLI, clears cached binary/version probes,
 * and returns the updated version status.
 */
export async function updateClaudeCli(options?: {
  command?: string;
  signal?: AbortSignal;
  registryUrl?: string;
}): Promise<ClaudeCliVersionInfo> {
  const command =
    options?.command ??
    (await resolveClaudeCliAsync(
      process.env,
      process.platform,
      options?.signal,
    ));

  if (!command) throw new ClaudeCliError('missing', claudeInstallHint());

  const env = claudeChildEnv();
  delete env.DISABLE_AUTOUPDATER;
  delete env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;

  const {stdout, stderr, code} = await runClaude(
    command,
    ['update'],
    env,
    120_000,
    options?.signal,
  );

  // Always clear cached binary/version probes so the next check reads the updated binary.
  versionCache.clear();
  resolvedCliCache = undefined;

  if (code !== 0) {
    const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n');
    const summary =
      combined
        .split('\n')
        .find(line => line.trim().length > 0)
        ?.trim() ?? `claude update exited with code ${code ?? 'unknown'}.`;

    throw new HostError(
      `Could not update Claude Code CLI automatically. ${summary}`,
      {
        code: 'claude-cli-update-failed',
        detail: combined.slice(-2000) || undefined,
      },
    );
  }

  const info = await claudeCliVersionInfo({
    command: options?.command,
    forceRefresh: true,
    signal: options?.signal,
    registryUrl: options?.registryUrl,
  });

  return (
    info ?? {
      installedVersion: null,
      latestVersion: null,
      updateAvailable: false,
    }
  );
}

function parseContextHint(raw: string | undefined): number {
  if (!raw) return 200_000;
  const match = /\[(\d+)([km])\]$/i.exec(raw);
  if (!match) return 200_000;
  const amount = Number(match[1]);
  const unit = match[2]!.toLowerCase();

  return unit === 'm' ? amount * 1_000_000 : amount * 1_000;
}

function formatModelNameFromId(id: string): string {
  const withoutDate = id.replace(/-\d{8}$/, '');
  const parts = withoutDate.split('-').filter(Boolean);
  const words: string[] = [];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const next = parts[i + 1];

    if (/^\d+$/.test(part) && next && /^\d+$/.test(next)) {
      words.push(`${part}.${next}`);
      i++;
    } else {
      words.push(part.charAt(0).toUpperCase() + part.slice(1));
    }
  }

  return words.join(' ');
}

function synthesizeClaudeCatalogModel(
  picker: ClaudePickerModel,
  id: string,
  rawWithSuffix: string,
): CatalogModel {
  const rawDisplay = picker.displayName?.trim() ?? '';
  const hasUsableDisplay =
    rawDisplay.length > 0 &&
    /[a-z]/i.test(rawDisplay) &&
    !/^default\b/i.test(rawDisplay);

  const name = hasUsableDisplay
    ? /^claude\b/i.test(rawDisplay)
      ? rawDisplay
      : `Claude ${rawDisplay}`
    : formatModelNameFromId(id);

  const levels = (picker.supportedEffortLevels ?? []).filter(
    level => !NON_REASONING_EFFORT_LEVELS.has(level.toLowerCase()),
  );

  const reasoning =
    levels.length > 0
      ? {via: 'effort' as const, levels}
      : picker.supportsEffort || picker.supportsAdaptiveThinking
        ? {via: 'effort' as const, levels: ['low', 'medium', 'high', 'max']}
        : null;

  const selector = rawWithSuffix.trim();

  return {
    id,
    ...(selector && selector !== id ? {cliModelId: selector} : {}),
    name,
    providerId: 'anthropic',
    contextWindow: parseContextHint(rawWithSuffix),
    maxOutput: 64_000,
    reasoning,
    releaseDate: '',
    input: ['text', 'image', 'pdf'],
    lab: 'anthropic',
    capabilities: {
      tools: true,
      vision: true,
      pdf: true,
      reasoning: Boolean(reasoning),
      structuredOutput: true,
      streaming: true,
    },
  };
}

export type ClaudePickerModel = z.infer<typeof pickerModelSchema>;

export async function claudePickerModels(
  configDir?: string,
  options: {command?: string; signal?: AbortSignal} = {},
): Promise<ClaudePickerModel[] | undefined> {
  const command =
    options.command ??
    (await resolveClaudeCliAsync(
      process.env,
      process.platform,
      options.signal,
    ));

  if (!command || options.signal?.aborted) return undefined;
  const env = claudeChildEnv(configDir);

  if (process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC === undefined) {
    delete env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
  }

  if (process.env.DISABLE_TELEMETRY === undefined) {
    delete env.DISABLE_TELEMETRY;
  }

  const child = claudeSpawn(
    command,
    [
      '-p',
      '--model',
      'sonnet',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--tools',
      '',
      '--setting-sources',
      '',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--disable-slash-commands',
      '--no-session-persistence',
    ],
    {
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    },
  );

  return new Promise(resolve => {
    let settled = false;

    const finish = (value: ClaudePickerModel[] | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      killTree(child);
      resolve(value);
    };

    const onAbort = () => finish(undefined);
    options.signal?.addEventListener('abort', onAbort, {once: true});

    const timer = setTimeout(() => finish(undefined), 30_000);
    timer.unref();
    const lines = createInterface({input: child.stdout!});
    lines.on('line', line => {
      if (!line.startsWith('{')) return;

      try {
        const row = JSON.parse(line) as {
          type?: string;
          response?: {response?: {models?: unknown}};
        };

        if (row.type !== 'control_response') return;
        const models = z
          .array(pickerModelSchema)
          .safeParse(row.response?.response?.models);

        finish(models.success ? models.data : undefined);
      } catch {
        // Ignore non-JSON or partial lines.
      }
    });

    child.on('error', () => finish(undefined));
    child.on('close', () => finish(undefined));
    child.stdin!.on('error', () => {});
    child.stdin!.end(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'loop-picker',
        request: {subtype: 'initialize'},
      })}\n`,
    );
  });
}

export async function discoverClaudeSubscriptionModels(
  configDir: string | undefined,
  catalog: Catalog,
  options: {command?: string; signal?: AbortSignal} = {},
): Promise<CatalogModel[] | undefined> {
  const local = catalog.anthropic?.models ?? [];
  const offered = await claudePickerModels(configDir, options);
  if (!offered?.length) return undefined;

  const localById = new Map(local.map(model => [model.id, model]));
  const matchedCatalogIds = new Set<string>();
  const synthesized = new Map<string, CatalogModel>();

  for (const picker of offered) {
    let matchedInCatalog = false;

    for (const raw of [picker.resolvedModel, picker.value]) {
      if (!raw) continue;
      const stripped = raw.replace(/\[\d+[km]\]$/i, '');
      const undated = stripped.replace(/-\d{8}$/, '');

      for (const candidate of [raw, stripped, undated]) {
        if (localById.has(candidate)) {
          matchedCatalogIds.add(candidate);
          matchedInCatalog = true;
        }
      }
    }

    if (matchedInCatalog) continue;

    // Preserve CLI-advertised models that aren't in the models.dev catalog yet
    // (e.g. brand-new releases or offline/stale catalog snapshots).
    const rawPrimary = picker.resolvedModel ?? picker.value;
    const strippedId = rawPrimary.replace(/\[\d+[km]\]$/i, '').trim();

    if (!strippedId || BARE_MODEL_ALIASES.has(strippedId.toLowerCase())) {
      continue;
    }

    const isDefaultAlias = picker.value.toLowerCase() === 'default';

    if (!synthesized.has(strippedId) || !isDefaultAlias) {
      synthesized.set(
        strippedId,
        synthesizeClaudeCatalogModel(picker, strippedId, rawPrimary),
      );
    }
  }

  const matched = local.filter(model => matchedCatalogIds.has(model.id));
  const combined = [...matched, ...synthesized.values()];

  return combined.length ? combined : local.length ? local : undefined;
}

type Block = Record<string, unknown>;

interface InertMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

function stripCache(block: Block): Block {
  const {cache_control: _drop, ...rest} = block;

  if (Array.isArray(rest.content)) {
    rest.content = (rest.content as Block[]).map(stripCache);
  }

  return rest;
}

function plainText(block: unknown): block is Block {
  return (
    typeof block === 'object' &&
    block !== null &&
    (block as Block).type === 'text' &&
    Object.keys(block).every(key =>
      ['type', 'text', 'cache_control'].includes(key),
    )
  );
}

function sameBlock(left: unknown, right: unknown): boolean {
  return (
    JSON.stringify(stripCache(left as Block)) ===
    JSON.stringify(stripCache(right as Block))
  );
}

function blockText(
  message: {content?: unknown} | undefined,
): string | undefined {
  if (!message) return undefined;
  if (typeof message.content === 'string') return message.content;

  if (
    Array.isArray(message.content) &&
    message.content.length === 1 &&
    plainText(message.content[0])
  ) {
    return (message.content[0] as Block).text as string;
  }

  return undefined;
}

const DATE_LINE =
  /^(?:<system-reminder>\n)?Today's date is \d{4}-\d{2}-\d{2}\.(?:\n<\/system-reminder>)?$/;

function moveMark(from: Block[], to: Block | undefined) {
  const mark = from.map(block => block.cache_control).find(Boolean);
  if (mark && to && to.cache_control === undefined) to.cache_control = mark;
}

function lastBlock(
  message: {content?: unknown} | undefined,
): Block | undefined {
  if (!message) return undefined;
  if (typeof message.content === 'string') return undefined;

  if (Array.isArray(message.content)) {
    return message.content.at(-1) as Block | undefined;
  }

  return undefined;
}

function stabilize(raw: string, host: Block[][]): string {
  try {
    const body = JSON.parse(raw) as {
      messages?: Array<{role?: string; content?: unknown}>;
      thinking?: {type?: string};
      temperature?: number;
      top_p?: number;
      top_k?: number;
      context_management?: {edits?: Array<{type?: string}>};
    };

    const messages = body.messages;
    if (!Array.isArray(messages) || !messages.length) return raw;
    let changed = false;

    const thinks =
      body.thinking?.type === 'enabled' || body.thinking?.type === 'adaptive';

    // The CLI turns thinking on when the request didn't mention it, and Anthropic refuses sampling settings with it.
    if (thinks) {
      for (const setting of ['temperature', 'top_p', 'top_k'] as const) {
        if (body[setting] === undefined) continue;
        delete body[setting];
        changed = true;
      }
    }

    const edits = body.context_management?.edits;

    if (Array.isArray(edits) && !thinks) {
      const kept = edits.filter(
        edit => !edit.type?.startsWith('clear_thinking'),
      );

      if (kept.length !== edits.length) {
        if (kept.length) body.context_management!.edits = kept;
        else delete body.context_management;
        changed = true;
      }
    }

    const last = messages.at(-1)!;
    const firstSystem = messages.find(message => message.role === 'system');
    const trailing = blockText(last);

    if (
      last.role === 'system' &&
      firstSystem &&
      firstSystem !== last &&
      trailing &&
      DATE_LINE.test(trailing)
    ) {
      const previous = messages.at(-2);

      if (typeof firstSystem.content === 'string') {
        firstSystem.content += `\n\n${trailing}`;
      } else {
        const target = lastBlock(firstSystem);

        if (target && typeof target.text === 'string') {
          target.text += `\n\n${trailing}`;
        }
      }

      moveMark(
        Array.isArray(last.content) ? (last.content as Block[]) : [],
        lastBlock(previous),
      );

      messages.pop();
      changed = true;
    }

    const results = new Map<string, Block>();

    for (const content of host) {
      for (const block of content) {
        if (
          block.type === 'tool_result' &&
          typeof block.tool_use_id === 'string'
        ) {
          results.set(block.tool_use_id, block);
        }
      }
    }

    let userIndex = 0;

    for (const message of messages) {
      if (message.role !== 'user') continue;
      const expected = host[userIndex];
      userIndex += 1;
      if (!Array.isArray(message.content)) continue;
      const content = message.content as Block[];

      for (const native of content) {
        if (native.type !== 'tool_result') continue;
        const wanted = results.get(String(native.tool_use_id));
        if (!wanted) continue;

        if (
          typeof wanted.content === 'string' &&
          typeof native.content === 'string' &&
          native.content.startsWith(wanted.content)
        ) {
          native.content = wanted.content;
          changed = true;
        } else if (
          Array.isArray(wanted.content) &&
          Array.isArray(native.content)
        ) {
          const hostBlocks = wanted.content as Block[];
          const nativeBlocks = native.content as Block[];

          if (nativeBlocks.length >= hostBlocks.length) {
            let restorable = true;

            for (let at = 0; at < hostBlocks.length; at++) {
              const left = nativeBlocks[at]!;
              const right = hostBlocks[at]!;

              if (
                plainText(left) &&
                plainText(right) &&
                typeof left.text === 'string' &&
                typeof right.text === 'string' &&
                left.text.startsWith(right.text)
              ) {
                continue;
              }

              if (!sameBlock(left, right)) restorable = false;
            }

            if (
              restorable &&
              nativeBlocks.slice(hostBlocks.length).every(plainText)
            ) {
              native.content = hostBlocks.map((block, at) =>
                plainText(block) && plainText(nativeBlocks[at])
                  ? block
                  : nativeBlocks[at],
              );

              changed = true;
            }
          }
        }
      }

      if (expected) {
        const target = expected.map(stripCache);
        const start = content.length - target.length;

        if (
          start > 0 &&
          content.slice(0, start).every(plainText) &&
          target.every((block, offset) =>
            sameBlock(content[start + offset], block),
          )
        ) {
          const removed = content.splice(0, start);
          moveMark(removed, content[0]);
          changed = true;
        }
      }
    }

    return changed ? JSON.stringify(body) : raw;
  } catch {
    return raw;
  }
}

/** Reassembles an Anthropic SSE stream into a single JSON message object for non-streaming (`generateText`) callers. */
async function collectAnthropicSseToJson(
  response: Response,
): Promise<Response> {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let message: Record<string, unknown> = {
    id: 'msg_claude_cli',
    type: 'message',
    role: 'assistant',
    content: [],
    model: '',
    stop_reason: null,
    stop_sequence: null,
    usage: {input_tokens: 0, output_tokens: 0},
  };

  const blocks = new Map<number, Record<string, unknown>>();
  const jsonBufs = new Map<number, string>();
  let sawMessageStart = false;
  let sawMessageStop = false;
  let sseError: Record<string, unknown> | undefined;

  let toolJsonError: Error | undefined;
  let dataLines: string[] = [];

  const flushEvent = () => {
    if (!dataLines.length) return;
    const raw = dataLines.join('\n').trim();
    dataLines = [];
    if (!raw || raw === '[DONE]') return;

    try {
      const event = JSON.parse(raw) as Record<string, unknown>;

      if (event.type === 'error') {
        sseError = event;
      } else if (event.type === 'message_start' && event.message) {
        sawMessageStart = true;
        message = {
          ...(event.message as Record<string, unknown>),
          content: [],
        };
      } else if (event.type === 'message_stop') {
        sawMessageStop = true;
      } else if (
        event.type === 'content_block_start' &&
        typeof event.index === 'number' &&
        event.content_block
      ) {
        const block = {...(event.content_block as Record<string, unknown>)};
        blocks.set(event.index, block);
        if (block.type === 'tool_use') jsonBufs.set(event.index, '');
      } else if (
        event.type === 'content_block_delta' &&
        typeof event.index === 'number' &&
        event.delta
      ) {
        const block = blocks.get(event.index);
        const delta = event.delta as Record<string, unknown>;
        if (!block) return;

        if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          block.text = `${typeof block.text === 'string' ? block.text : ''}${delta.text}`;
        } else if (
          delta.type === 'thinking_delta' &&
          typeof delta.thinking === 'string'
        ) {
          block.thinking = `${typeof block.thinking === 'string' ? block.thinking : ''}${delta.thinking}`;
        } else if (
          delta.type === 'signature_delta' &&
          typeof delta.signature === 'string'
        ) {
          block.signature = `${typeof block.signature === 'string' ? block.signature : ''}${delta.signature}`;
        } else if (
          delta.type === 'input_json_delta' &&
          typeof delta.partial_json === 'string'
        ) {
          jsonBufs.set(
            event.index,
            `${jsonBufs.get(event.index) ?? ''}${delta.partial_json}`,
          );
        }
      } else if (
        event.type === 'content_block_stop' &&
        typeof event.index === 'number'
      ) {
        const block = blocks.get(event.index);

        if (block?.type === 'tool_use') {
          const buf = jsonBufs.get(event.index) ?? '';

          if (buf) {
            try {
              block.input = JSON.parse(buf) as unknown;
            } catch {
              toolJsonError = new Error(
                'Claude upstream returned malformed tool_use input JSON.',
              );
            }
          } else if (block.input === undefined) {
            block.input = {};
          }
        }
      } else if (event.type === 'message_delta') {
        const delta = event.delta as Record<string, unknown> | undefined;

        if (delta) {
          if (delta.stop_reason !== undefined) {
            message.stop_reason = delta.stop_reason;
          }

          if (delta.stop_sequence !== undefined) {
            message.stop_sequence = delta.stop_sequence;
          }
        }

        if (event.usage && typeof event.usage === 'object') {
          message.usage = {
            ...(message.usage as Record<string, unknown>),
            ...(event.usage as Record<string, unknown>),
          };
        }
      }
    } catch {}
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    if (line === '') {
      flushEvent();

      return;
    }

    if (line.startsWith('data:')) {
      const payload = line.slice(5);
      dataLines.push(payload.startsWith(' ') ? payload.slice(1) : payload);
    }
  };

  for (;;) {
    const {value, done} = await reader.read();
    if (done) break;
    pending += decoder.decode(value, {stream: true});
    let index: number;

    while ((index = pending.indexOf('\n')) >= 0) {
      processLine(pending.slice(0, index));
      pending = pending.slice(index + 1);
    }
  }

  pending += decoder.decode();
  if (pending) processLine(pending);
  flushEvent();

  if (toolJsonError) throw toolJsonError;

  if (sseError) {
    const errorType =
      typeof (sseError.error as {type?: unknown} | undefined)?.type === 'string'
        ? (sseError.error as {type: string}).type
        : undefined;

    const statusByType: Record<string, number> = {
      invalid_request_error: 400,
      authentication_error: 401,
      permission_error: 403,
      not_found_error: 404,
      request_too_large: 413,
      rate_limit_error: 429,
      overloaded_error: 529,
    };

    return new Response(JSON.stringify(sseError), {
      status: (errorType && statusByType[errorType]) || 502,
      headers: {'content-type': 'application/json'},
    });
  }

  if (!sawMessageStart || !sawMessageStop) {
    throw new Error(
      'Claude upstream stream ended unexpectedly before completion.',
    );
  }

  message.content = [...blocks.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, block]) => block);

  return new Response(JSON.stringify(message), {
    status: 200,
    headers: {'content-type': 'application/json'},
  });
}

function killTree(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null) return;

  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });

    return;
  }

  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

let sharedCwd: string | undefined;
let sharedCwdExitRegistered = false;

function cleanupSharedCwd(): void {
  if (!sharedCwd) return;
  const dir = sharedCwd;
  sharedCwd = undefined;

  try {
    rmSync(dir, {recursive: true, force: true});
  } catch {}
}

function turnCwd(): string {
  if (!sharedCwd || !existsSync(sharedCwd)) {
    sharedCwd = mkdtempSync(join(tmpdir(), 'loop-claude-'));

    if (!sharedCwdExitRegistered) {
      sharedCwdExitRegistered = true;
      process.once('exit', cleanupSharedCwd);
    }
  }

  return sharedCwd;
}

function sessionUuid(system: string, first: unknown): string {
  const hex = createHash('sha256')
    .update(JSON.stringify([system, first ?? null]))
    .digest('hex')
    .slice(0, 32);

  const bytes = hex.split('');
  bytes[12] = '4';
  bytes[16] = ['8', '9', 'a', 'b'][parseInt(hex[16]!, 16) % 4]!;
  const flat = bytes.join('');

  return `${flat.slice(0, 8)}-${flat.slice(8, 12)}-${flat.slice(12, 16)}-${flat.slice(16, 20)}-${flat.slice(20)}`;
}

let activeTurns = 0;
const turnQueue: Array<{admit: () => void; drop: (error: Error) => void}> = [];

function releaseTurn() {
  activeTurns -= 1;
  const next = turnQueue.shift();

  if (next) {
    activeTurns += 1;
    next.admit();
  }
}

function acquireTurn(signal: AbortSignal, limit: number): Promise<() => void> {
  if (signal.aborted) return Promise.reject(new Error('Request was aborted'));

  if (activeTurns < limit) {
    activeTurns += 1;

    return Promise.resolve(releaseTurn);
  }

  const wait = modelWait.getStore();
  wait?.queued();

  return new Promise<() => void>((resolve, reject) => {
    const entry = {
      admit: () => {
        wait?.started();
        signal.removeEventListener('abort', abort);
        resolve(releaseTurn);
      },
      drop: (error: Error) => reject(error),
    };

    const abort = () => {
      const at = turnQueue.indexOf(entry);
      if (at >= 0) turnQueue.splice(at, 1);
      entry.drop(new Error('Request was aborted'));
    };

    signal.addEventListener('abort', abort, {once: true});
    turnQueue.push(entry);
  });
}

interface Relay {
  url: string;
  admitted: Promise<Response>;
  outcome(): {status: number; body: string} | undefined;
  close(): void;
}

const ALLOWED_ANTHROPIC_BETA = /^fast-mode-/i;

function extractAllowedAnthropicBetas(
  headersInit: NonNullable<Parameters<typeof fetch>[1]>['headers'],
): string[] {
  if (!headersInit) return [];
  const raw = new Headers(headersInit).get('anthropic-beta');
  if (!raw) return [];

  return raw
    .split(',')
    .map(token => token.trim())
    .filter(token => ALLOWED_ANTHROPIC_BETA.test(token));
}

function startRelay(input: {
  upstream: string;
  host: Block[][];
  names: Map<string, string>;
  mcpTools?: readonly InertMcpTool[];
  extraBetas?: readonly string[];
  signal: AbortSignal;
  onNativeRequest(): void;
  onAuthRetry?(): void;
  onStreamEnd?(): void;
}): Promise<Relay> {
  const prefix = `/loop-${randomBytes(16).toString('hex')}`;
  const controller = new AbortController();
  const signal = AbortSignal.any([input.signal, controller.signal]);
  let used = false;
  let authRetry = false;
  let lastStatus = 0;
  let lastError = '';
  let settle!: (response: Response) => void;
  let fail!: (error: Error) => void;
  let settled = false;

  const admitted = new Promise<Response>((resolve, reject) => {
    settle = response => {
      if (!settled) {
        settled = true;
        resolve(response);
      }
    };

    fail = error => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };
  });

  admitted.catch(() => {});

  const onAbort = () => fail(new Error('Request was aborted'));

  if (input.signal.aborted) {
    fail(new Error('Request was aborted'));
  } else {
    input.signal.addEventListener('abort', onAbort, {once: true});
  }

  const respondNative = (
    res: ServerResponse,
    status: number,
    headers: Record<string, string>,
    body: string,
  ) => {
    res.writeHead(status, headers);
    res.end(body);
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const path = (req.url ?? '').split('?')[0]!;

      if (path === `${prefix}/mcp` && input.mcpTools?.length) {
        if (req.method === 'DELETE') {
          res.writeHead(200);
          res.end();

          return;
        }

        if (req.method !== 'POST') {
          res.writeHead(405);
          res.end();

          return;
        }

        try {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          const row = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            id?: unknown;
            method?: string;
            params?: {protocolVersion?: string};
          };

          if (!('id' in row)) {
            res.writeHead(202);
            res.end();

            return;
          }

          let result: Record<string, unknown> = {};

          if (row.method === 'initialize') {
            result = {
              protocolVersion: row.params?.protocolVersion ?? '2025-03-26',
              capabilities: {tools: {}},
              serverInfo: {name: 'loop-inert', version: '1'},
            };
          } else if (row.method === 'tools/list') {
            result = {tools: input.mcpTools};
          } else if (row.method === 'tools/call') {
            result = {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'Denied: Boxy executes its own tools.',
                },
              ],
            };
          }

          respondNative(
            res,
            200,
            {'content-type': 'application/json'},
            JSON.stringify({jsonrpc: '2.0', id: row.id, result}),
          );
        } catch {
          respondNative(
            res,
            400,
            {'content-type': 'application/json'},
            '{"jsonrpc":"2.0","error":{"code":-32700,"message":"Parse error"}}',
          );
        }

        return;
      }

      if (req.method !== 'POST' || path !== `${prefix}/v1/messages`) {
        respondNative(
          res,
          404,
          {'content-type': 'application/json'},
          '{"type":"error","error":{"type":"not_found_error","message":"Unknown route"}}',
        );

        return;
      }

      const retryAllowed =
        used &&
        !authRetry &&
        lastStatus === 401 &&
        lastError.includes('authentication_error');

      if (used && !retryAllowed) {
        req.resume();
        respondNative(
          res,
          400,
          {'content-type': 'application/json'},
          '{"type":"error","error":{"type":"invalid_request_error","message":"LOOP_CLAUDE_ADMISSION_CONSUMED"}}',
        );

        return;
      }

      if (retryAllowed) {
        authRetry = true;
        lastStatus = 0;
        lastError = '';
      }

      used = true;

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      for await (const chunk of req) {
        const buf = chunk as Buffer;
        totalBytes += buf.length;

        if (totalBytes > MAX_RELAY_BODY_BYTES) {
          const tooLargeBody =
            '{"type":"error","error":{"type":"invalid_request_error","message":"Request body too large"}}';

          respondNative(
            res,
            413,
            {'content-type': 'application/json'},
            tooLargeBody,
          );

          settle(
            new Response(tooLargeBody, {
              status: 413,
              headers: {'content-type': 'application/json'},
            }),
          );

          return;
        }

        chunks.push(buf);
      }

      const raw = Buffer.concat(chunks).toString('utf8');
      input.onNativeRequest();
      const payload = stabilize(raw, input.host);

      const headers: Record<string, string> = {};

      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value !== 'string') continue;

        if (
          [
            'host',
            'connection',
            'content-length',
            'transfer-encoding',
            'accept-encoding',
            'proxy-authorization',
            'proxy-connection',
          ].includes(name)
        ) {
          continue;
        }

        headers[name] = value;
      }

      headers['accept-encoding'] = 'identity';

      if (input.extraBetas?.length) {
        const existing = (headers['anthropic-beta'] ?? '')
          .split(',')
          .map(token => token.trim())
          .filter(Boolean);

        const merged = [...new Set([...existing, ...input.extraBetas])];
        headers['anthropic-beta'] = merged.join(',');
      }

      const query = (req.url ?? '').includes('?')
        ? `?${(req.url ?? '').split('?')[1]}`
        : '';

      let response: Response;

      try {
        response = await fetch(`${input.upstream}/v1/messages${query}`, {
          method: 'POST',
          headers,
          body: payload,
          signal,
          redirect: 'error',
        });
      } catch (error) {
        if (signal.aborted) return;
        let message = error instanceof Error ? error.message : String(error);

        for (
          let cause = error instanceof Error ? error.cause : undefined,
            depth = 0;
          depth < 4 && cause instanceof Error;
          cause = cause.cause, depth++
        ) {
          const code = (cause as NodeJS.ErrnoException).code;

          if (typeof code === 'string') {
            message = `${message} (${code})`;
            break;
          }
        }

        // Keep the original error: its code is what tells a retryable network drop apart.
        fail(
          new Error(`Claude upstream request failed: ${message}`, {
            cause: error,
          }),
        );

        respondNative(
          res,
          502,
          {'content-type': 'application/json'},
          '{"type":"error","error":{"type":"api_error","message":"Claude upstream request failed"}}',
        );

        return;
      }

      lastStatus = response.status;
      const replyHeaders: Record<string, string> = {};
      response.headers.forEach((value, name) => {
        if (
          [
            'connection',
            'transfer-encoding',
            'server',
            'date',
            'content-length',
            'content-encoding',
          ].includes(name)
        ) {
          return;
        }

        replyHeaders[name] = value;
      });

      if (response.status !== 200 || !response.body) {
        const text = await response.text().catch(() => '');
        lastError = text.slice(0, 65_536);
        respondNative(res, response.status, replyHeaders, text);

        if (
          response.status === 401 &&
          !authRetry &&
          lastError.includes('authentication_error')
        ) {
          input.onAuthRetry?.();

          return;
        }

        settle(
          new Response(text, {status: response.status, headers: replyHeaders}),
        );

        return;
      }

      res.writeHead(200, replyHeaders);
      const toCaller = new PassThrough();
      let streamEnded = false;

      const notifyStreamEnd = () => {
        if (streamEnded) return;
        streamEnded = true;
        input.onStreamEnd?.();
      };

      toCaller.once('close', notifyStreamEnd);

      settle(
        new Response(
          Readable.toWeb(toCaller) as unknown as ReadableStream<Uint8Array>,
          {
            status: 200,
            headers: {...replyHeaders, 'content-type': 'text/event-stream'},
          },
        ),
      );

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = '';
      let streamError: Error | undefined;

      const rewrite = (line: string) => {
        if (!line.startsWith('data:')) return line;

        try {
          const event = JSON.parse(line.slice(5).trim()) as {
            type?: string;
            content_block?: {type?: string; name?: string};
          };

          const block = event.content_block;

          if (
            event.type === 'content_block_start' &&
            block?.type === 'tool_use' &&
            typeof block.name === 'string'
          ) {
            const bare = input.names.get(block.name);

            if (bare) {
              block.name = bare;

              return `data: ${JSON.stringify(event)}`;
            }
          }
        } catch {}

        return line;
      };

      try {
        for (;;) {
          const {value, done} = await reader.read();
          if (done) break;
          const chunk = Buffer.from(value);
          if (!res.destroyed) res.write(chunk);
          pending += decoder.decode(value, {stream: true});
          let index: number;

          while ((index = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, index);
            pending = pending.slice(index + 1);
            if (!toCaller.destroyed) toCaller.write(`${rewrite(line)}\n`);
          }
        }

        pending += decoder.decode();
        if (pending && !toCaller.destroyed) toCaller.write(rewrite(pending));
      } catch (error) {
        streamError = error instanceof Error ? error : new Error(String(error));

        if (!toCaller.destroyed) {
          toCaller.destroy(streamError);
        }

        if (!res.destroyed) {
          res.destroy();
        }
      } finally {
        if (!streamError) {
          if (!res.destroyed) res.end();
          if (!toCaller.destroyed) toCaller.end();
        }

        notifyStreamEnd();
      }
    })().catch(() => {
      res.destroy();
    });
  });

  server.on('clientError', (_error, socket) => socket.destroy());

  return new Promise<Relay>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        url: `http://127.0.0.1:${port}${prefix}`,
        admitted,
        outcome: () =>
          lastStatus ? {status: lastStatus, body: lastError} : undefined,
        close() {
          input.signal.removeEventListener('abort', onAbort);
          controller.abort();
          server.closeAllConnections();
          server.close();
        },
      });
    });
  });
}

export function createClaudeCodeFetch(
  options: {
    configDir?: string;
    accountId?: string;
    command?: string;
    upstream?: string;
    concurrency?: number;
    startTimeoutMs?: number;
    onRequest?: () => void;
  } = {},
): typeof fetch {
  const upstream = options.upstream ?? 'https://api.anthropic.com';
  const parsed = new URL(upstream);
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname);

  if (
    parsed.protocol !== 'https:' &&
    !(parsed.protocol === 'http:' && loopback)
  ) {
    throw new Error(
      'Claude upstream must be HTTPS or a loopback test fixture.',
    );
  }

  return async (_input, init) => {
    const signal = init?.signal ?? new AbortController().signal;
    if (signal.aborted) throw new Error('Request was aborted');

    const command =
      options.command ??
      (await resolveClaudeCliAsync(process.env, process.platform, signal));

    if (signal.aborted) throw new Error('Request was aborted');
    if (!command) throw new ClaudeCliError('missing', claudeInstallHint());

    await assertMinimumVersion(command, signal);
    if (signal.aborted) throw new Error('Request was aborted');

    await verifyAccountIdentity(
      command,
      options.configDir,
      options.accountId,
      signal,
    );

    if (signal.aborted) throw new Error('Request was aborted');
    const release = await acquireTurn(signal, options.concurrency ?? 6);
    let cleaned = false;
    let relay: Relay | undefined;
    let child: ChildProcess | undefined;
    let directory: string | undefined;
    let nativeRequest = false;
    let finishTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (finishTimer) clearTimeout(finishTimer);
      signal.removeEventListener('abort', onAbort);
      release();
      relay?.close();
      if (child) killTree(child);

      if (directory) {
        try {
          rmSync(directory, {recursive: true, force: true});
        } catch {}
      }
    };

    const onAbort = () => cleanup();
    signal.addEventListener('abort', onAbort, {once: true});

    if (signal.aborted) {
      cleanup();
      throw new Error('Request was aborted');
    }

    try {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<
        string,
        unknown
      >;

      const wantsStream = body.stream === true;
      const system = Array.isArray(body.system)
        ? (body.system as Block[])
            .map(block => String(block.text ?? ''))
            .join('\n\n')
        : typeof body.system === 'string'
          ? body.system
          : '';

      const tools = (Array.isArray(body.tools) ? body.tools : []) as Array<
        Record<string, unknown> & {
          type?: string;
          name?: string;
          description?: string;
          input_schema?: unknown;
          strict?: boolean;
        }
      >;

      const isServerTool = (tool: {type?: string}) =>
        typeof tool.type === 'string' && tool.type !== 'custom';

      const customTools = tools.filter(
        (tool): tool is typeof tool & {name: string} =>
          !isServerTool(tool) && typeof tool.name === 'string',
      );

      const names = new Map<string, string>();
      const wire = new Map<string, string>();

      for (const tool of customTools) {
        const native =
          tool.name.length > 50
            ? `${tool.name.slice(0, 41)}_${createHash('sha256').update(tool.name).digest('hex').slice(0, 8)}`
            : tool.name;

        names.set(TOOL_PREFIX + native, tool.name);
        wire.set(tool.name, TOOL_PREFIX + native);
      }

      const frames: Array<{
        type: string;
        message: {role: string; content: Block[]};
        shouldQuery?: boolean;
        text_not_typed?: boolean;
      }> = [];

      for (const message of (body.messages ?? []) as Array<{
        role: string;
        content: unknown;
      }>) {
        if (message.role === 'system') continue;

        if (message.role === 'user') {
          const content = (
            typeof message.content === 'string'
              ? [{type: 'text', text: message.content}]
              : (message.content as Block[])
          ).map(stripCache);

          const last = frames.at(-1);
          if (last?.type === 'user') last.message.content.push(...content);
          else frames.push({type: 'user', message: {role: 'user', content}});
        } else if (message.role === 'assistant') {
          const rawBlocks: Block[] =
            typeof message.content === 'string'
              ? [{type: 'text', text: message.content}]
              : (message.content as Block[]);

          const content = rawBlocks.map(block =>
            block.type === 'tool_use'
              ? {
                  ...stripCache(block),
                  name: wire.get(String(block.name)) ?? block.name,
                }
              : stripCache(block),
          );

          if (content.length) {
            frames.push({
              type: 'assistant',
              message: {role: 'assistant', content},
            });
          }
        }
      }

      const last = frames.at(-1);

      if (!last || last.type !== 'user' || !last.message.content.length) {
        throw new Error('Claude Code replay needs a final user message.');
      }

      const extra: Record<string, unknown> = {};

      if (typeof body.max_tokens === 'number') {
        extra.max_tokens = body.max_tokens;
      }

      if (body.thinking) extra.thinking = body.thinking;
      if (body.output_config) extra.output_config = body.output_config;

      if (body.output_format !== undefined) {
        extra.output_format = body.output_format;
      }

      if (body.speed !== undefined) extra.speed = body.speed;
      if (body.temperature !== undefined) extra.temperature = body.temperature;
      if (body.top_p !== undefined) extra.top_p = body.top_p;
      if (body.top_k !== undefined) extra.top_k = body.top_k;

      if (body.stop_sequences !== undefined) {
        extra.stop_sequences = body.stop_sequences;
      }

      if (body.tool_choice !== undefined) {
        const tc = body.tool_choice as {type?: unknown; name?: unknown} | null;

        extra.tool_choice =
          tc &&
          typeof tc === 'object' &&
          tc.type === 'tool' &&
          typeof tc.name === 'string'
            ? {...tc, name: wire.get(tc.name) ?? tc.name}
            : body.tool_choice;
      }

      if (body.context_management !== undefined) {
        extra.context_management = body.context_management;
      }

      if (tools.length) {
        extra.tools = tools.map(tool =>
          isServerTool(tool)
            ? tool
            : {
                name:
                  (typeof tool.name === 'string' && wire.get(tool.name)) ||
                  tool.name,
                description: tool.description ?? '',
                input_schema: tool.input_schema ?? {
                  type: 'object',
                  properties: {},
                },
                ...(tool.strict !== undefined ? {strict: tool.strict} : {}),
                eager_input_streaming: true,
              },
        );
      }

      directory = mkdtempSync(join(tmpdir(), 'loop-claude-turn-'));
      const effort = (body.output_config as {effort?: string} | undefined)
        ?.effort;

      writeFileSync(join(directory, 'system.md'), system);
      writeFileSync(
        join(directory, 'settings.json'),
        JSON.stringify({
          env: {CLAUDE_CODE_EXTRA_BODY: JSON.stringify(extra)},
        }),
      );

      const mcpTools: InertMcpTool[] = customTools.map(tool => ({
        name: (wire.get(tool.name) ?? tool.name).slice(TOOL_PREFIX.length),
        description: tool.description ?? '',
        inputSchema: (tool.input_schema as
          | Record<string, unknown>
          | undefined) ?? {
          type: 'object',
          properties: {},
        },
      }));

      const scheduleFinish = () => {
        if (cleaned || finishTimer) return;
        finishTimer = setTimeout(cleanup, 250);
        finishTimer.unref();
      };

      const startTimeout = options.startTimeoutMs ?? MODEL_SILENCE_TIMEOUT_MS;
      let headerDeadline = Date.now() + startTimeout;

      const extraBetas = extractAllowedAnthropicBetas(init?.headers);

      relay = await startRelay({
        upstream,
        host: frames
          .filter(frame => frame.type === 'user')
          .map(frame => frame.message.content),
        names,
        ...(mcpTools.length ? {mcpTools} : {}),
        extraBetas,
        signal,
        onNativeRequest: () => {
          nativeRequest = true;
          headerDeadline = Date.now() + startTimeout;
          options.onRequest?.();
        },
        onAuthRetry: () => {
          headerDeadline = Date.now() + startTimeout;
        },
        onStreamEnd: () => {
          if (wantsStream) scheduleFinish();
        },
      });

      const mcpConfig: Record<string, unknown> = mcpTools.length
        ? {
            mcpServers: {
              loop: {
                type: 'http',
                url: `${relay.url}/mcp`,
              },
            },
          }
        : {mcpServers: {}};

      if (signal.aborted) {
        throw new Error('Request was aborted');
      }

      const env = claudeChildEnv(options.configDir);
      env.ANTHROPIC_BASE_URL = relay.url;

      if (typeof extra.max_tokens === 'number') {
        env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(extra.max_tokens);
      }

      const args = [
        '-p',
        '--model',
        String(body.model ?? 'sonnet'),
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--tools',
        '',
        '--system-prompt-file',
        join(directory, 'system.md'),
        '--settings',
        join(directory, 'settings.json'),
        '--setting-sources',
        '',
        '--strict-mcp-config',
        '--mcp-config',
        JSON.stringify(mcpConfig),
        '--disable-slash-commands',
        '--max-turns',
        '1',
        '--permission-mode',
        'dontAsk',
        '--no-session-persistence',
        '--session-id',
        sessionUuid(system, frames[0]?.message),
      ];

      if (
        effort &&
        ['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)
      ) {
        args.push('--effort', effort);
      }

      child = claudeSpawn(command, args, {
        cwd: turnCwd(),
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });

      const active = child;
      const stderr: string[] = [];
      active.stderr?.on('data', (chunk: Buffer) => {
        stderr.push(chunk.toString());
        if (stderr.length > 40) stderr.shift();
      });

      active.stdin?.on('error', () => {});

      const events: Array<Record<string, unknown>> = [];
      let notify: (() => void) | undefined;
      let closed = false;
      let nativeError: {code?: string; text: string} | undefined;
      const lines = createInterface({input: active.stdout!});
      lines.on('line', line => {
        if (!line.startsWith('{')) return;

        try {
          const row = JSON.parse(line) as Record<string, unknown>;
          const msg = row.message as
            | {error?: string; content?: Block[]}
            | undefined;

          if (row.type === 'assistant' && (row.error || msg?.error)) {
            nativeError = {
              code: String(row.error ?? msg?.error),
              text:
                (msg?.content ?? [])
                  .filter(block => block.type === 'text')
                  .map(block => String(block.text ?? ''))
                  .join('\n') || String(row.error),
            };
          }

          if (!nativeRequest) {
            events.push(row);
          }

          notify?.();
        } catch {}
      });

      active.on('close', () => {
        closed = true;
        notify?.();
      });

      active.on('error', error => {
        nativeError = {text: error.message};
        closed = true;
        notify?.();
      });

      const nextEvent = async (
        predicate: (row: Record<string, unknown>) => boolean,
        timeout: number,
      ) => {
        const deadline = Date.now() + timeout;

        for (;;) {
          if (signal.aborted) return undefined;
          const found = events.find(predicate);
          if (found) return found;
          if (nativeError && !nativeRequest) return undefined;
          if (closed) return undefined;
          if (Date.now() > deadline) return undefined;
          await new Promise<void>(resolve => {
            const done = () => {
              clearTimeout(timer);
              signal.removeEventListener('abort', done);
              resolve();
            };

            const timer = setTimeout(done, 50);
            signal.addEventListener('abort', done, {once: true});
            notify = done;
          });

          notify = undefined;
        }
      };

      const write = (frame: Record<string, unknown>) => {
        if (signal.aborted) {
          return Promise.reject(new Error('Request was aborted'));
        }

        return new Promise<void>((resolve, reject) => {
          active.stdin!.write(`${JSON.stringify(frame)}\n`, error =>
            error ? reject(error) : resolve(),
          );
        });
      };

      for (let index = 0; index < frames.length; index++) {
        if (signal.aborted) throw new Error('Request was aborted');
        const frame = frames[index]!;

        if (frame.type === 'user' && index < frames.length - 1) {
          await write({...frame, shouldQuery: false});
          const ack = await nextEvent(
            row => row.type === 'result' && row.num_turns === 0,
            30_000,
          );

          if (signal.aborted) throw new Error('Request was aborted');

          if (!ack) {
            throw new Error(
              `Claude Code did not acknowledge replayed history${nativeError ? `: ${nativeError.text}` : ''}${stderr.length ? ` (${stderr.join('').trim().slice(-300)})` : ''}`,
            );
          }

          events.length = 0;
        } else if (frame.type === 'user') {
          await write({...frame, text_not_typed: true});
        } else {
          await write(frame);
        }
      }

      active.stdin!.end();

      headerDeadline = Date.now() + startTimeout;

      let watchTimer: ReturnType<typeof setTimeout> | undefined;
      let stopWatch = false;

      const failureWatch = (async () => {
        await new Promise<void>(resolve => {
          const check = () => {
            if (stopWatch || closed || signal.aborted) return resolve();
            if (Date.now() > headerDeadline) return resolve();
            watchTimer = setTimeout(check, 50);
          };

          check();
        });

        if (stopWatch) {
          return new Promise<Response>(() => {});
        }

        if (signal.aborted) {
          throw new Error('Request was aborted');
        }

        const outcome = relay?.outcome();

        if (outcome?.status) {
          const outcomeBody =
            outcome.body ||
            JSON.stringify({
              type: 'error',
              error: {
                type:
                  outcome.status === 401 ? 'authentication_error' : 'api_error',
                message: `Claude upstream returned HTTP ${outcome.status}.`,
              },
            });

          return new Response(outcomeBody, {
            status: outcome.status,
            headers: {'content-type': 'application/json'},
          });
        }

        if (Date.now() > headerDeadline) {
          return new Response(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'api_error',
                message: nativeRequest
                  ? `Claude Code did not receive a response within ${Math.round(startTimeout / 1000)}s.`
                  : `Claude Code did not send a request within ${Math.round(startTimeout / 1000)}s.`,
              },
            }),
            {status: 504, headers: {'content-type': 'application/json'}},
          );
        }

        const status = nativeError?.code
          ? NATIVE_ERROR_STATUS[nativeError.code]
          : undefined;

        const detail =
          nativeError?.text ||
          stderr.join('').trim().slice(-400) ||
          'Claude Code exited before sending the request.';

        return new Response(
          JSON.stringify({
            type: 'error',
            error: {
              type: status === 401 ? 'authentication_error' : 'api_error',
              message: detail,
            },
          }),
          {
            status: status ?? 500,
            headers: {'content-type': 'application/json'},
          },
        );
      })();

      failureWatch.catch(() => {});

      const response = await Promise.race([
        relay.admitted,
        failureWatch,
      ]).finally(() => {
        stopWatch = true;
        if (watchTimer) clearTimeout(watchTimer);
      });

      if (response.status !== 200) {
        if (response.status === 401) {
          clearAccountCheckCache(command, options.configDir);
        }

        cleanup();

        return response;
      }

      if (!wantsStream) {
        try {
          return await collectAnthropicSseToJson(response);
        } finally {
          cleanup();
        }
      }

      return response;
    } catch (error) {
      cleanup();
      throw error;
    }
  };
}
