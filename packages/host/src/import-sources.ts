import {readdirSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';

import {parseSkill} from '@n8n-werk/core';
import {
  McpSecretName,
  McpServerConfig,
  McpServerName,
} from '@n8n-werk/protocol';
import {type ImportApp, ImportAppId} from '@n8n-werk/protocol/host-api/imports';
import {parse as parseToml} from 'smol-toml';

import {parseJsonc} from './jsonc';
import {findSecrets} from './secret-scan';

/** An MCP server another agent has, in Boxy's own config shape. Secrets are still inline. */
export interface FoundServer {
  name: string;
  config: McpServerConfig;
  from: ImportAppId[];
  /** Boxy has a server of this name already. */
  existing: boolean;
}

interface FoundProject {
  /** The folder, as the file system spells it. */
  path: string;
  from: ImportAppId[];
  /** The folder is a project's source already. */
  existing: boolean;
  /** Unix ms timestamp of the latest local activity. */
  lastActiveAt?: number;
}

interface FoundSkill {
  /** Its folder's name, which is also the folder it is copied to. */
  name: string;
  dir: string;
  from: ImportAppId[];
  /** `~/.agents/skills` has a skill of this name already. */
  existing: boolean;
}

/** Why an installed app's data couldn't be read. Fixed words only: never a path or anything from its files. */
type ImportProblem =
  | 'invalid-config'
  | 'unreadable-database'
  | 'changed-format'
  | `unexpected-error (${string})`;

type Report = (problem: ImportProblem) => void;

export interface FoundSetup {
  apps: ImportApp[];
  /** What couldn't be read, for the log. Those apps are also marked `unreadable`. */
  problems: {app: ImportAppId; problem: ImportProblem}[];
  servers: FoundServer[];
  projects: FoundProject[];
  skills: FoundSkill[];
}

/** What Boxy already has, so a scan can tell what is new. */
export interface Existing {
  /** MCP server names. */
  servers: readonly string[];
  /** Folders that are already a project's source. */
  folders: readonly string[];
}

/** What one agent has, as its files give it. */
interface AppSetup {
  /** Its server maps, by name; several when it keeps them in more than one file. */
  servers: Json[];
  /** How its server entries are written. */
  dialect: Dialect;
  projects: string[];
  skillDirs: string[];
}

type Dialect = 'standard' | 'codex' | 'opencode';
type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const exists = (file: string) => {
  try {
    return statSync(file, {throwIfNoEntry: false});
  } catch {
    return undefined;
  }
};

/** A file's text, or undefined when it can't be read. */
function read(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** Strict JSON first, as some of these files are megabytes; comments and trailing commas only when that fails. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return parseJsonc(text);
  }
}

/** An object from a file a person may have edited by hand; undefined when missing, empty or broken (which is reported). */
function readObject(
  file: string,
  report?: Report,
  parse: (text: string) => unknown = parseJson,
): Json | undefined {
  const text = read(file)?.replace(/^\uFEFF/, '');

  if (text === undefined) {
    if (exists(file)) report?.('invalid-config');

    return undefined;
  }

  if (!text.trim()) return undefined;

  try {
    const value = parse(text);
    if (isObject(value)) return value;
  } catch {
    // Reported below, without the parser's message: it can quote the file.
  }

  report?.('invalid-config');

  return undefined;
}

/** An object under `key` in an app's config; empty when it isn't set, reported when it is something else. */
function section(config: Json | undefined, key: string, report: Report): Json {
  const value = config?.[key];
  if (isObject(value)) return value;
  if (value !== undefined && value !== null) report('changed-format');

  return {};
}

const strings = (v: unknown): Record<string, string> | undefined => {
  if (!isObject(v)) return undefined;

  const out = Object.fromEntries(
    Object.entries(v).filter(
      (e): e is [string, string] => typeof e[1] === 'string',
    ),
  );

  return Object.keys(out).length > 0 ? out : undefined;
};

const list = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.length > 0 && v.every(x => typeof x === 'string')
    ? v
    : undefined;

const text = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v : undefined;

/** One server entry in Boxy's shape, or undefined when it isn't a usable server. */
function toConfig(
  entry: unknown,
  dialect: Dialect,
  home: string,
): McpServerConfig | undefined {
  if (!isObject(entry)) return undefined;
  let draft: Json;

  if (dialect === 'opencode') {
    // `command` is the program and its arguments together; `{env:NAME}` reads the environment.
    const command = list(entry.command);

    draft = {
      command: command?.[0],
      args: command && command.length > 1 ? command.slice(1) : undefined,
      env: strings(entry.environment),
      url: text(entry.url),
      headers: strings(entry.headers),
      disabled: entry.enabled === false ? true : undefined,
    };
  } else if (dialect === 'codex') {
    const headers = {
      ...strings(entry.http_headers),
      // Headers whose value Codex reads from an environment variable.
      ...Object.fromEntries(
        Object.entries(strings(entry.env_http_headers) ?? {}).map(
          ([header, name]) => [header, `\${${name}}`],
        ),
      ),
      ...(text(entry.bearer_token_env_var)
        ? {Authorization: `Bearer \${${entry.bearer_token_env_var as string}}`}
        : {}),
    };

    draft = {
      command: text(entry.command),
      args: list(entry.args),
      env: strings(entry.env),
      url: text(entry.url),
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      disabled: entry.enabled === false ? true : undefined,
    };
  } else {
    draft = {
      command: text(entry.command),
      args: list(entry.args),
      env: strings(entry.env),
      url: text(entry.url) ?? text(entry.serverUrl) ?? text(entry.httpUrl),
      headers: strings(entry.headers),
      disabled: entry.disabled === true ? true : undefined,
    };
  }

  // The other agents' ways of reading the environment and the home folder, in Boxy's `${NAME}` form.
  const translated = JSON.parse(
    JSON.stringify(draft, (_, v) =>
      typeof v === 'string'
        ? v
            .replaceAll(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, '${$1}')
            .replaceAll(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, '${$1}')
            .replaceAll('${userHome}', home)
        : v,
    ),
  );

  const parsed = McpServerConfig.safeParse(translated);

  return parsed.success ? parsed.data : undefined;
}

/** A name Boxy accepts for a server, as close to the original as it allows; undefined when nothing is left. */
function serverName(name: string): string | undefined {
  const clean = name
    .trim()
    .replaceAll(/[^A-Za-z0-9_-]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, 40);

  return McpServerName.safeParse(clean).success ? clean : undefined;
}

/** Where a server connects to: its URL, also when it's reached through `mcp-remote`, or the command that starts it. */
function target({url, command, args = []}: McpServerConfig): string {
  const bridge = args.findIndex(a => /^mcp-remote(?:@|$)/.test(a));
  const remote =
    bridge >= 0 && args.length === bridge + 2 ? args[bridge + 1] : undefined;

  const address = url ?? remote;

  return address
    ? address.replace(/\/+$/, '')
    : JSON.stringify([command, ...args]);
}

/** Whether two entries are one server: the same target, and no variable or header set differently, e.g. another account. */
function sameServer(a: McpServerConfig, b: McpServerConfig): boolean {
  const agree = (
    x: Record<string, string> = {},
    y: Record<string, string> = {},
  ) => Object.entries(x).every(([k, v]) => !Object.hasOwn(y, k) || y[k] === v);

  return (
    target(a) === target(b) &&
    agree(a.env, b.env) &&
    agree(a.headers, b.headers)
  );
}

/**
 * Adds one app's server to those found. One that another app has too is listed once; a different one of the same name
 * is listed beside it under a name of its own ("linear-codex"), so neither is lost.
 */
function collectServer(
  servers: Map<string, FoundServer[]>,
  rawName: string,
  config: McpServerConfig,
  app: ImportAppId,
  haveServers: ReadonlySet<string>,
): void {
  // A name with nothing Boxy accepts in it, e.g. one in Japanese.
  const name = serverName(rawName) ?? 'connection';
  const group = servers.get(name.toLowerCase()) ?? [];
  servers.set(name.toLowerCase(), group);
  const same = group.find(s => sameServer(s.config, config));

  if (same) {
    if (!same.from.includes(app)) same.from.push(app);

    return;
  }

  const taken = new Set(
    [...servers.values()].flat().map(s => s.name.toLowerCase()),
  );

  const withSuffix = (suffix: string) =>
    `${name.slice(0, 40 - suffix.length)}${suffix}`;

  let free = name;
  if (group.length > 0 && !group.some(s => s.from.includes(app)))
    free = withSuffix(`-${app}`);
  for (let n = 2; taken.has(free.toLowerCase()); n++)
    free = withSuffix(`-${n}`);

  group.push({
    name: free,
    config,
    from: [app],
    existing: haveServers.has(free.toLowerCase()),
  });
}

/** `LANG_TRACER_TOKEN` from "lang-tracer token": a name a secret can have. */
export function secretName(words: string): string {
  const name = words
    .toUpperCase()
    .replaceAll(/[^A-Z0-9]+/g, '_')
    .replaceAll(/^_+|_+$/g, '')
    .slice(0, 100);

  return /^[A-Z_]/.test(name) ? name : `MCP_${name}`.slice(0, 100);
}

const SECRET_WORDS = /key|token|secret|password|passwd|credential|auth|cookie/i;
/** "Bearer abc": the scheme stays in the config, only what follows it is secret. */
const SCHEME = /^(Bearer|Basic|Token)\s+(?=\S)/i;
/** A flag, header or query parameter that holds a secret: stricter than SECRET_WORDS, as "--author" is common here. */
const SECRET_PARAM =
  /(?:key|token|secret|password|passwd|credentials?|authorization|cookie|(?:^|[-_])pat)$/i;

/** "--max-token 4096", "--use-token true": a setting, whatever the flag is called. */
const PLAIN_VALUE = /^(?:\d{1,8}|true|false)$/i;

/**
 * A server's config with its secrets taken out: each becomes a `${NAME}` placeholder, and the values come back by name
 * to save apart from the config. In `env` and `headers` a value is a secret when its variable or header is named like
 * one, or it looks like a credential; in `args` and `url`, when its flag or query parameter is, it's a URL's password, or it
 * looks like a credential. What is already a placeholder stays.
 */
export function liftSecrets(
  server: string,
  config: McpServerConfig,
): {config: McpServerConfig; secrets: Record<string, string>} {
  const secrets: Record<string, string> = {};

  /** Takes a value out under `name`, or the next free one, and returns its placeholder. */
  const take = (wanted: string, secret: string): string => {
    let name = wanted;

    // Two values that would share a name, e.g. headers differing only in punctuation.
    for (
      let n = 2;
      Object.hasOwn(secrets, name) && secrets[name] !== secret;
      n++
    )
      name = `${wanted.slice(0, 96)}_${n}`;
    secrets[name] = secret;

    return `\${${name}}`;
  };

  const lift = (
    values: Record<string, string> | undefined,
    nameFor: (key: string) => string,
  ) =>
    values &&
    Object.fromEntries(
      Object.entries(values).map(([key, value]) => {
        const scheme = SCHEME.exec(value)?.[0] ?? '';
        const secret = value.slice(scheme.length);

        if (
          !secret.trim() ||
          value.includes('${') ||
          !(SECRET_WORDS.test(key) || findSecrets(`${key}=${value}`).length > 0)
        )
          return [key, value];

        return [key, scheme + take(nameFor(key), secret)];
      }),
    );

  const paramName = (param: string) =>
    secretName(`${server}_${/authorization$/i.test(param) ? 'token' : param}`);

  /** Secrets in a URL's query and its password, kept as they're encoded there. */
  const liftUrl = (text: string) =>
    text
      .replaceAll(
        /([?&]([\w.-]+)=)([^&#\s]+)/g,
        (all, before: string, param: string, value: string) =>
          SECRET_PARAM.test(param) && !PLAIN_VALUE.test(value)
            ? before + take(paramName(param), value)
            : all,
      )
      .replaceAll(
        /(:\/\/[^\s/:@?#]*:)([^\s/@?#]+)(?=@)/g,
        (_, before: string, password: string) =>
          before + take(paramName('password'), password),
      );

  const liftArg = (arg: string, previous: string | undefined) => {
    if (arg.includes('${')) return arg;

    // ["--api-key", "abc"]
    const flag = /^--?([\w.-]+)$/.exec(previous ?? '')?.[1];

    if (
      flag &&
      SECRET_PARAM.test(flag) &&
      arg.trim() &&
      !arg.startsWith('-') &&
      !PLAIN_VALUE.test(arg)
    )
      return take(paramName(flag), arg);

    // "--api-key=abc", "API_KEY=abc" and "Authorization: Bearer abc"
    const pair =
      /^(-{0,2}([\w.-]+)\s*[=:]\s*(?:(?:Bearer|Basic|Token)\s+)?)(\S[\s\S]*)$/i.exec(
        arg,
      );

    if (pair && SECRET_PARAM.test(pair[2]!) && !PLAIN_VALUE.test(pair[3]!))
      return pair[1]! + take(paramName(pair[2]!), pair[3]!);

    const lifted = liftUrl(arg);
    if (lifted !== arg) return lifted;

    return findSecrets(arg).length > 0 ? take(paramName('arg'), arg) : arg;
  };

  const env = lift(config.env, key =>
    McpSecretName.safeParse(key).success ? key : secretName(`${server}_${key}`),
  );

  const headers = lift(config.headers, paramName);
  const args = config.args?.map((arg, i, all) => liftArg(arg, all[i - 1]));
  const url =
    config.url && !config.url.includes('${') ? liftUrl(config.url) : config.url;

  return {
    config: {
      ...config,
      ...(args && {args}),
      ...(url && {url}),
      ...(env && {env}),
      ...(headers && {headers}),
    },
    secrets,
  };
}

/** The folders a `file://` workspace was opened on, from a VS Code-style `workspaceStorage` folder. */
function vscodeWorkspaces(storage: string): string[] {
  let entries: string[];

  try {
    entries = readdirSync(storage);
  } catch {
    return [];
  }

  return entries.flatMap(entry => {
    const folder = readObject(
      path.join(storage, entry, 'workspace.json'),
    )?.folder;

    // Remote and virtual workspaces have other schemes.
    if (typeof folder !== 'string' || !folder.startsWith('file://')) return [];

    try {
      return [fileURLToPath(folder)];
    } catch {
      return [];
    }
  });
}

/** Where an Electron/VS Code-style desktop app keeps its user data on each platform. */
function appUserData(
  home: string,
  platform: NodeJS.Platform,
  product: string,
): string {
  if (platform === 'darwin')
    return path.join(home, 'Library', 'Application Support', product);
  if (platform === 'win32')
    return path.join(home, 'AppData', 'Roaming', product);

  return path.join(home, '.config', product);
}

/** The MCP server maps from VS Code's user config, `~/.vscode/mcp.json`, Cline, and Roo Code. */
function readVscodeServers(
  home: string,
  vscodeData: string,
  report: Report,
): Json[] {
  const sources: Array<[string, 'servers' | 'mcpServers']> = [
    [path.join(vscodeData, 'User', 'mcp.json'), 'servers'],
    [path.join(home, '.vscode', 'mcp.json'), 'servers'],
    [path.join(home, '.vscode', 'mcp.json'), 'mcpServers'],
    [
      path.join(
        vscodeData,
        'User',
        'globalStorage',
        'saoudrizwan.claude-dev',
        'settings',
        'cline_mcp_settings.json',
      ),
      'mcpServers',
    ],
    [
      path.join(
        vscodeData,
        'User',
        'globalStorage',
        'rooveterinaryinc.roo-cline',
        'settings',
        'mcp_settings.json',
      ),
      'mcpServers',
    ],
  ];

  return sources.map(([file, key]) =>
    section(readObject(file, report), key, report),
  );
}

interface SqliteModule {
  DatabaseSync: typeof DatabaseSync;
}

/** Loads Node's built-in SQLite module when the runtime provides it; undefined otherwise. */
function loadSqlite(): SqliteModule | undefined {
  try {
    const mod = process.getBuiltinModule?.('node:sqlite') as
      | Partial<SqliteModule>
      | undefined;

    return typeof mod?.DatabaseSync === 'function'
      ? (mod as SqliteModule)
      : undefined;
  } catch {
    return undefined;
  }
}

/** What `query` reads from another app's SQLite database; undefined when it is missing, or can't be read (which is reported). */
function readSqlite<T>(
  file: string,
  query: (db: DatabaseSync) => T,
  report: Report,
): T | undefined {
  if (!exists(file)) return undefined;
  const sqlite = loadSqlite();

  if (!sqlite) {
    report('unreadable-database');

    return undefined;
  }

  let db: DatabaseSync | undefined;

  try {
    db = new sqlite.DatabaseSync(file, {readOnly: true, timeout: 500});

    return query(db);
  } catch {
    report('unreadable-database');

    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
}

/**
 * The project folders opencode knows about: rows in its SQLite databases (`opencode.db`, or channel databases such as
 * `opencode-beta.db`), and legacy per-project JSON files under `storage/project` from older versions.
 */
function opencodeProjects(dataDir: string, report: Report): string[] {
  const folders: string[] = [];
  let entries: string[];

  try {
    entries = readdirSync(dataDir);
  } catch {
    return folders;
  }

  for (const entry of entries) {
    if (!/^opencode(?:-[^.]+)?\.db$/.test(entry)) continue;

    const rows = readSqlite(
      path.join(dataDir, entry),
      db => {
        const columns = new Set(
          (
            db.prepare('PRAGMA table_info(project)').all() as {name?: unknown}[]
          ).map(c => c.name),
        );

        if (!columns.has('worktree')) {
          report('changed-format');

          return [];
        }

        const sql = columns.has('time_archived')
          ? 'SELECT worktree FROM project WHERE time_archived IS NULL'
          : 'SELECT worktree FROM project';

        return db.prepare(sql).all() as {worktree?: unknown}[];
      },
      report,
    );

    for (const row of rows ?? [])
      if (typeof row.worktree === 'string') folders.push(row.worktree);
  }

  // Older opencode versions stored one JSON file per project under `storage/project`.
  const legacyDir = path.join(dataDir, 'storage', 'project');
  let legacyFiles: string[];

  try {
    legacyFiles = readdirSync(legacyDir);
  } catch {
    return folders;
  }

  for (const file of legacyFiles) {
    if (!file.endsWith('.json')) continue;
    const worktree = readObject(path.join(legacyDir, file))?.worktree;
    if (typeof worktree === 'string') folders.push(worktree);
  }

  return folders;
}

/**
 * The repos and folders added to Orca on this computer, from each profile's state database. Ones on another machine
 * (SSH or a paired Orca) and ones hidden from its sidebar are left out.
 */
function orcaProjects(profilesDir: string, report: Report): string[] {
  let profiles: string[];

  try {
    profiles = readdirSync(profilesDir);
  } catch {
    return [];
  }

  const databases = profiles
    .map(profile => path.join(profilesDir, profile, 'profile-state.db'))
    .filter(file => exists(file));

  // Profiles without the database: a version of Orca that keeps its state somewhere else.
  if (profiles.some(p => !p.startsWith('.')) && databases.length === 0)
    report('changed-format');

  return databases.flatMap(file => {
    const repos = readSqlite(
      file,
      db => {
        const row = db
          .prepare(
            "SELECT payload FROM profile_state_documents WHERE domain = 'repos'",
          )
          .get() as {payload?: unknown} | undefined;

        return typeof row?.payload === 'string'
          ? (JSON.parse(row.payload) as unknown)
          : null;
      },
      report,
    );

    // Already reported.
    if (repos === undefined) return [];

    if (
      !Array.isArray(repos) ||
      (repos.length > 0 &&
        !repos.some(r => isObject(r) && typeof r.path === 'string'))
    ) {
      report('changed-format');

      return [];
    }

    return repos.flatMap((repo: unknown) =>
      isObject(repo) &&
      typeof repo.path === 'string' &&
      !repo.connectionId &&
      (!repo.executionHostId || repo.executionHostId === 'local') &&
      !repo.hiddenAt
        ? [repo.path]
        : [],
    );
  });
}

const T3_STATE_DB = /^state(?:v(\d+))?\.sqlite$/;

/**
 * The active project workspaces in T3 Code, read from its highest-version state database in `~/.t3/userdata`.
 * Picking the newest `state*.sqlite` avoids resurrecting deleted or archived projects from a frozen v1 snapshot
 * kept alongside `statev2.sqlite` after an upgrade.
 */
function t3CodeProjects(userdataDir: string, report: Report): string[] {
  let entries: string[];

  try {
    entries = readdirSync(userdataDir);
  } catch {
    return [];
  }

  const databases = entries
    .flatMap(entry => {
      const match = T3_STATE_DB.exec(entry);
      if (!match) return [];
      const file = path.join(userdataDir, entry);
      if (!exists(file)?.isFile()) return [];

      return [{file, version: match[1] ? Number(match[1]) : 1}];
    })
    .sort((a, b) => b.version - a.version);

  const latest = databases[0];

  if (!latest) {
    if (entries.some(e => !e.startsWith('.'))) report('changed-format');

    return [];
  }

  const rows = readSqlite(
    latest.file,
    db => {
      const columns = new Set(
        (
          db.prepare('PRAGMA table_info(projection_projects)').all() as {
            name?: unknown;
          }[]
        ).map(c => c.name),
      );

      if (!columns.has('workspace_root')) {
        report('changed-format');

        return [];
      }

      const select = columns.has('tracked_folders_json')
        ? 'workspace_root, tracked_folders_json'
        : 'workspace_root';

      const filters: string[] = [];
      if (columns.has('deleted_at')) filters.push('deleted_at IS NULL');
      if (columns.has('archived_at')) filters.push('archived_at IS NULL');

      const where = filters.length > 0 ? ` WHERE ${filters.join(' AND ')}` : '';

      return db
        .prepare(`SELECT ${select} FROM projection_projects${where}`)
        .all() as {workspace_root?: unknown; tracked_folders_json?: unknown}[];
    },
    report,
  );

  const folders: string[] = [];

  for (const row of rows ?? []) {
    if (typeof row.workspace_root === 'string')
      folders.push(row.workspace_root);

    if (typeof row.tracked_folders_json === 'string') {
      try {
        const tracked = JSON.parse(row.tracked_folders_json) as unknown;

        if (Array.isArray(tracked)) {
          for (const entry of tracked) {
            if (isObject(entry) && typeof entry.path === 'string')
              folders.push(entry.path);
          }
        }
      } catch {
        // Malformed tracked_folders_json never drops workspace_root or breaks the scan.
      }
    }
  }

  return folders;
}

const APP_NAMES: Record<ImportAppId, string> = {
  'claude-code': 'Claude Code',
  'claude-desktop': 'Claude Desktop',
  codex: 'Codex',
  cursor: 'Cursor',
  vscode: 'VS Code',
  windsurf: 'Windsurf',
  kiro: 'Kiro',
  'gemini-cli': 'Gemini CLI',
  opencode: 'opencode',
  orca: 'Orca',
  't3-code': 'T3 Code',
};

function readStandardServers(file: string, report: Report): Json {
  return section(readObject(file, report), 'mcpServers', report);
}

/** Reads one app's setup; undefined when it isn't installed. */
type Reader = (report: Report) => AppSetup | undefined;

function vscodeForkReader(
  home: string,
  platform: NodeJS.Platform,
  opts: {
    product: string;
    configDir: string;
    mcpFile: string;
    requireConfigDir?: boolean;
  },
): Reader {
  return report => {
    const userData = appUserData(home, platform, opts.product);
    const installed = opts.requireConfigDir
      ? exists(opts.configDir)
      : exists(opts.configDir) || exists(userData);

    if (!installed) return undefined;

    return {
      servers: [readStandardServers(opts.mcpFile, report)],
      dialect: 'standard',
      projects: vscodeWorkspaces(
        path.join(userData, 'User', 'workspaceStorage'),
      ),
      skillDirs: [path.join(opts.configDir, 'skills')],
    };
  };
}

/** How each agent's setup is read, in the order shown. */
function appReaders(
  home: string,
  platform: NodeJS.Platform,
): [ImportAppId, Reader][] {
  const at = (...parts: string[]) => path.join(home, ...parts);

  return [
    [
      'claude-code',
      // One file for its user-wide servers and the folders it was run in.
      report => {
        const claude = readObject(at('.claude.json'), report);
        if (!exists(at('.claude.json')) && !exists(at('.claude')))
          return undefined;

        return {
          servers: [section(claude, 'mcpServers', report)],
          dialect: 'standard',
          projects: Object.keys(section(claude, 'projects', report)),
          skillDirs: [at('.claude', 'skills')],
        };
      },
    ],
    [
      'claude-desktop',
      // Its official user-wide MCP server config.
      report => {
        const config = path.join(
          appUserData(home, platform, 'Claude'),
          'claude_desktop_config.json',
        );

        if (!exists(config)) return undefined;

        return {
          servers: [readStandardServers(config, report)],
          dialect: 'standard',
          projects: [],
          skillDirs: [],
        };
      },
    ],
    [
      'codex',
      // CLI and desktop app alike.
      report => {
        if (!exists(at('.codex'))) return undefined;
        const config = readObject(
          at('.codex', 'config.toml'),
          report,
          parseToml,
        );

        return {
          servers: [section(config, 'mcp_servers', report)],
          dialect: 'codex',
          projects: Object.keys(section(config, 'projects', report)),
          skillDirs: [at('.codex', 'skills')],
        };
      },
    ],
    [
      'cursor',
      vscodeForkReader(home, platform, {
        product: 'Cursor',
        configDir: at('.cursor'),
        mcpFile: at('.cursor', 'mcp.json'),
        requireConfigDir: true,
      }),
    ],
    [
      'vscode',
      report => {
        const data = appUserData(home, platform, 'Code');
        if (!exists(data) && !exists(at('.vscode'))) return undefined;

        return {
          servers: readVscodeServers(home, data, report),
          dialect: 'standard',
          projects: vscodeWorkspaces(
            path.join(data, 'User', 'workspaceStorage'),
          ),
          skillDirs: [at('.vscode', 'skills')],
        };
      },
    ],
    [
      'windsurf',
      vscodeForkReader(home, platform, {
        product: 'Windsurf',
        configDir: at('.codeium', 'windsurf'),
        mcpFile: at('.codeium', 'windsurf', 'mcp_config.json'),
      }),
    ],
    [
      'kiro',
      vscodeForkReader(home, platform, {
        product: 'Kiro',
        configDir: at('.kiro'),
        mcpFile: at('.kiro', 'settings', 'mcp.json'),
      }),
    ],
    [
      'gemini-cli',
      report => {
        const settings = at('.gemini', 'settings.json');
        const skills = at('.gemini', 'skills');
        if (!exists(settings) && !exists(skills)) return undefined;

        return {
          servers: [readStandardServers(settings, report)],
          dialect: 'standard',
          projects: [],
          skillDirs: [skills],
        };
      },
    ],
    [
      'opencode',
      report => {
        const dir = at('.config', 'opencode');
        const data = at('.local', 'share', 'opencode');
        if (!exists(dir) && !exists(data)) return undefined;

        const config = ['opencode.json', 'opencode.jsonc', 'config.json']
          .map(file => readObject(path.join(dir, file), report))
          .find(Boolean);

        return {
          servers: [section(config, 'mcp', report)],
          dialect: 'opencode',
          projects: opencodeProjects(data, report),
          skillDirs: [path.join(dir, 'skills'), path.join(dir, 'skill')],
        };
      },
    ],
    [
      'orca',
      // Only repos: the agents Orca runs have their own files, and servers added in Orca itself sit in a separate store.
      report => {
        const profiles = path.join(
          appUserData(home, platform, 'orca'),
          'profiles',
        );

        if (!exists(profiles)) return undefined;

        return {
          servers: [],
          dialect: 'standard',
          projects: orcaProjects(profiles, report),
          skillDirs: [],
        };
      },
    ],
    [
      't3-code',
      // Only workspaces: T3 Code delegates MCP servers and skills to the underlying agents (Claude Code, Codex, etc.).
      report => {
        const userdata = at('.t3', 'userdata');
        if (!exists(userdata)?.isDirectory()) return undefined;

        return {
          servers: [],
          dialect: 'standard',
          projects: t3CodeProjects(userdata, report),
          skillDirs: [],
        };
      },
    ],
  ];
}

/**
 * Runs `work` for each app on its own, so one that throws never costs the others theirs. Comes back with what was
 * reported or thrown, each problem once per app.
 */
export function forEachApp<T>(
  apps: readonly (readonly [ImportAppId, T])[],
  work: (app: ImportAppId, value: T, report: Report) => void,
): FoundSetup['problems'] {
  return apps.flatMap(([app, value]) => {
    const problems = new Set<ImportProblem>();

    try {
      work(app, value, problem => problems.add(problem));
    } catch (err) {
      // Only the kind of error: its message can quote the app's files.
      problems.add(
        `unexpected-error (${err instanceof Error ? err.name : typeof err})`,
      );
    }

    return [...problems].map(problem => ({app, problem}));
  });
}

/** A folder as the file system spells it, so two spellings of one folder compare equal; undefined when it isn't one. */
function realFolder(folder: string): string | undefined {
  try {
    const real = realpathSync.native(folder);

    return statSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

const inside = (child: string, parent: string) => {
  const rel = path.relative(parent, child);

  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/** Rejects paths that are never user projects even before git resolution (home, root, node_modules, temp dirs). */
function isIgnoredPath(folder: string, home: string): boolean {
  if (folder === home || folder === path.parse(folder).root) return true;
  if (inside(home, folder)) return true;

  const parts = (
    inside(folder, home) ? path.relative(home, folder) : folder
  ).split(path.sep);

  if (parts.includes('node_modules')) return true;

  const temporary = [tmpdir(), '/tmp', '/private/tmp', '/var/folders'].flatMap(
    t => [t, realFolder(t) ?? t],
  );

  // A home folder that is itself temporary (a test's, a container's) has its projects there too.
  return temporary.some(
    t => !inside(home, t) && (folder === t || inside(folder, t)),
  );
}

/**
 * Whether a resolved folder is a project worth offering. Inside the home folder, dot-folders hold tools' own data;
 * linked worktrees inside dot-folders are resolved to their main repo before this check.
 */
function isProjectFolder(folder: string, home: string): boolean {
  if (isIgnoredPath(folder, home)) return false;

  const parts = (
    inside(folder, home) ? path.relative(home, folder) : folder
  ).split(path.sep);

  return !(inside(folder, home) && parts.some(p => p.startsWith('.')));
}

interface ResolvedProject {
  root: string;
  isRepo: boolean;
  gitDir?: string;
  worktreeGitDir?: string;
}

/**
 * Walks up from `folder` (stopping before `home` or filesystem root) to find an enclosing `.git`.
 * - Subdirectories inside a repo collapse to the repo root.
 * - Linked worktrees (`.git` file whose gitdir has a `commondir`) collapse to their main repo root when non-bare.
 * - Submodules (`.git` file without `commondir`) stay at their own root.
 */
function resolveGitProject(folder: string, home: string): ResolvedProject {
  const fsRoot = path.parse(folder).root;
  let dir = folder;

  while (dir !== home && dir !== fsRoot) {
    const dotGit = path.join(dir, '.git');
    const st = exists(dotGit);

    if (st) {
      if (st.isDirectory()) return {root: dir, isRepo: true, gitDir: dotGit};

      if (st.isFile()) {
        const to = /^gitdir:\s*(.+?)\s*$/m.exec(read(dotGit) ?? '')?.[1];

        if (to) {
          const own = path.resolve(dir, to);
          const commonRef = read(path.join(own, 'commondir'))?.trim();

          if (commonRef) {
            const common = realFolder(path.resolve(own, commonRef));

            if (
              common &&
              path.basename(common) === '.git' &&
              !/^\s*bare\s*=\s*true\b/im.test(
                read(path.join(common, 'config')) ?? '',
              )
            ) {
              const mainRoot = realFolder(path.dirname(common));

              if (mainRoot)
                return {
                  root: mainRoot,
                  isRepo: true,
                  gitDir: common,
                  worktreeGitDir: own,
                };
            }
          }

          return {root: dir, isRepo: true, gitDir: own};
        }
      }
    }

    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return {root: folder, isRepo: false};
}

/** Latest mtime (ms) across the folder and its git metadata files, so active repos & worktrees sort first. */
function activityTime(
  folder: string,
  gitDirs: (string | undefined)[],
): number | undefined {
  let latest = exists(folder)?.mtimeMs ?? 0;

  for (const gitDir of gitDirs) {
    if (!gitDir) continue;

    for (const rel of [
      'index',
      'HEAD',
      'FETCH_HEAD',
      path.join('logs', 'HEAD'),
    ]) {
      const mtime = exists(path.join(gitDir, rel))?.mtimeMs;
      if (mtime && mtime > latest) latest = mtime;
    }
  }

  return latest > 0 ? Math.round(latest) : undefined;
}

/** Timestamps within a minute of each other (e.g. folders created together) fall through to app count and name. */
const ACTIVITY_TIE_MS = 60 * 1000;

type ScannedProject = FoundProject & {isRepo: boolean};

/** Resolves one raw folder from an agent and merges it into `projects` under its canonical root. */
function collectProject(
  projects: Map<string, ScannedProject>,
  folder: string,
  app: ImportAppId,
  realHome: string,
  haveFolders: ReadonlySet<string>,
): void {
  const real = path.isAbsolute(folder) ? realFolder(folder) : undefined;
  if (!real || isIgnoredPath(real, realHome)) return;

  const resolved = resolveGitProject(real, realHome);
  if (!isProjectFolder(resolved.root, realHome)) return;

  const activeAt = activityTime(resolved.root, [
    resolved.gitDir,
    resolved.worktreeGitDir,
  ]);

  const found = projects.get(resolved.root);

  if (!found) {
    projects.set(resolved.root, {
      path: resolved.root,
      from: [app],
      existing: haveFolders.has(resolved.root),
      isRepo: resolved.isRepo,
      ...(activeAt !== undefined && {lastActiveAt: activeAt}),
    });

    return;
  }

  if (!found.from.includes(app)) found.from.push(app);
  if (resolved.isRepo) found.isRepo = true;

  if (
    activeAt !== undefined &&
    (found.lastActiveAt === undefined || activeAt > found.lastActiveAt)
  )
    found.lastActiveAt = activeAt;
}

/** Orders projects newest-first in fixed 1-minute buckets for strict weak ordering; ties fall through to app count, then name. */
function compareProjects(a: FoundProject, b: FoundProject): number {
  const bucketA = Math.floor((a.lastActiveAt ?? 0) / ACTIVITY_TIE_MS);
  const bucketB = Math.floor((b.lastActiveAt ?? 0) / ACTIVITY_TIE_MS);
  if (bucketA !== bucketB) return bucketB - bucketA;

  if (a.from.length !== b.from.length) return b.from.length - a.from.length;

  return byName({name: path.basename(a.path)}, {name: path.basename(b.path)});
}

const byName = (a: {name: string}, b: {name: string}) =>
  a.name.localeCompare(b.name, undefined, {sensitivity: 'base'});

/**
 * What the other agents have set up under `home`, with what Boxy already has marked `existing`. It only reads.
 * Something several agents have is listed once, with the config of the first that has it.
 */
export function findSetups(
  home: string,
  existing: Existing = {servers: [], folders: []},
  platform: NodeJS.Platform = process.platform,
): FoundSetup {
  const realHome = realFolder(home) ?? home;

  const haveServers = new Set(existing.servers.map(n => n.toLowerCase()));
  const haveFolders = new Set<string>();

  for (const folder of existing.folders) {
    const real = realFolder(folder) ?? folder;
    haveFolders.add(real);

    if (path.isAbsolute(real)) {
      haveFolders.add(resolveGitProject(real, realHome).root);
    }
  }

  const servers = new Map<string, FoundServer[]>();
  const projects = new Map<string, ScannedProject>();
  const skills = new Map<string, FoundSkill>();
  const globalSkills = path.join(home, '.agents', 'skills');

  const installed = new Set<ImportAppId>();

  const problems = forEachApp(
    appReaders(home, platform),
    (app, reader, report) => {
      const setup = reader(report);
      if (!setup) return;
      installed.add(app);

      for (const [rawName, entry] of setup.servers.flatMap(Object.entries)) {
        const config = toConfig(entry, setup.dialect, home);
        if (config) collectServer(servers, rawName, config, app, haveServers);
      }

      for (const folder of setup.projects)
        collectProject(projects, folder, app, realHome, haveFolders);

      for (const dir of setup.skillDirs) {
        let entries: string[];

        try {
          entries = readdirSync(dir);
        } catch {
          continue;
        }

        for (const entry of entries) {
          if (entry.startsWith('.')) continue;
          const skill = read(path.join(dir, entry, 'SKILL.md'));
          if (skill === undefined || 'error' in parseSkill(skill, entry))
            continue;
          const found = skills.get(entry);

          if (!found)
            skills.set(entry, {
              name: entry,
              dir: path.join(dir, entry),
              from: [app],
              existing: Boolean(exists(path.join(globalSkills, entry))),
            });
          else if (!found.from.includes(app)) found.from.push(app);
        }
      }
    },
  );

  const unreadable = new Map<ImportAppId, ImportApp['unreadable']>();

  // A mistake in a settings file is one the user can fix, so it's told apart, unless there is more wrong.
  for (const {app, problem} of problems)
    unreadable.set(
      app,
      problem === 'invalid-config' && unreadable.get(app) !== 'data'
        ? 'settings'
        : 'data',
    );

  // A non-repo folder holding other projects (a `~/Projects` someone opened once) is a container, not a project.
  const folders = [...projects.keys()];
  const leaves = [...projects.values()].filter(
    p => p.isRepo || !folders.some(other => inside(other, p.path)),
  );

  return {
    apps: ImportAppId.options
      .filter(id => installed.has(id) || unreadable.has(id))
      .map(id => ({
        id,
        name: APP_NAMES[id],
        ...(unreadable.has(id) && {unreadable: unreadable.get(id)}),
      })),
    problems,
    servers: [...servers.values()].flat().sort(byName),
    // Most recently active repos first, then ones most agents know, then name.
    projects: leaves
      .sort(compareProjects)
      .map(({isRepo: _, ...project}) => project),
    skills: [...skills.values()].sort(byName),
  };
}
