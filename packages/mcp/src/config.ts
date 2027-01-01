import {createHash} from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {writeFileAtomic} from '@n8n-werk/core';
import {
  McpConfigFile,
  McpServerConfig,
  McpServerName,
  type McpScope,
  n8nInstanceUrl,
} from '@n8n-werk/protocol';
import {APP_DATA_DIR} from '@n8n-werk/protocol/constants';

/**
 * Where Boxy keeps user-wide files: `~/.boxy`. It never reads or moves Boxy's `~/.n8n-werk` or `~/.n8n-loop`.
 * `N8N_WERK_HOME` / `N8N_LOOP_HOME` / `ROKURA_HOME` moves it, e.g. for tests.
 */
export function loopHome(): string {
  const set =
    process.env.N8N_WERK_HOME ||
    process.env.N8N_LOOP_HOME ||
    process.env.ROKURA_HOME;

  if (set) return set;

  return path.join(os.homedir(), APP_DATA_DIR);
}

/** A repository's MCP servers live beside its root in this file. */
export const WORKSPACE_MCP_FILE = '.mcp.json';

export function workspaceMcpFiles(dirs: readonly string[]): string[] {
  return dirs.map(dir => path.join(dir, WORKSPACE_MCP_FILE));
}

export function globalMcpFile(): string {
  return path.join(loopHome(), 'mcp.json');
}

export interface McpFile {
  file: string;
  /** Whether the file defines any entry, valid or not. */
  defines: boolean;
  /** SHA256 of the file's exact contents, so any change loses trust. */
  hash: string;
  /** The valid entries, by name. */
  servers: Record<string, McpServerConfig>;
  error?: string;
}

const MAX_MCP_FILE_BYTES = 1024 * 1024;

export function readMcpFile(file: string): McpFile {
  const failed = (error?: string): McpFile => ({
    file,
    servers: {},
    defines: false,
    hash: contentHash(undefined),
    ...(error ? {error} : {}),
  });

  let stat;

  try {
    stat = statSync(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;

    if (code === 'ENOENT' || code === 'ENOTDIR') {
      try {
        if (lstatSync(file).isSymbolicLink()) return failed('Broken symlink.');
      } catch {
        // Truly missing.
      }

      return failed();
    }

    return failed(err instanceof Error ? err.message : String(err));
  }

  if (!stat.isFile()) return failed('Not a regular file.');
  if (stat.size > MAX_MCP_FILE_BYTES)
    return failed(
      `File is too large (over ${MAX_MCP_FILE_BYTES / (1024 * 1024)} MB).`,
    );

  try {
    return parseMcpFile(file, readFileSync(file, 'utf8'));
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

/** A config's servers from its text; `file` names where it came from. No text: no servers. */
export function parseMcpFile(file: string, text: string | undefined): McpFile {
  const empty: McpFile = {
    file,
    servers: {},
    defines: false,
    hash: contentHash(text),
  };

  if (text === undefined) return empty;
  let raw: unknown;

  try {
    raw = JSON.parse(text);
  } catch (err) {
    return {...empty, error: `Not valid JSON: ${(err as Error).message}`};
  }

  const parsed = McpConfigFile.safeParse(raw);
  if (!parsed.success)
    return {...empty, error: 'Expected an object with "mcpServers".'};

  const servers: Record<string, McpServerConfig> = {};
  const problems: string[] = [];

  for (const [name, value] of Object.entries(parsed.data.mcpServers)) {
    const validName = McpServerName.safeParse(name);
    const config = McpServerConfig.safeParse(value);
    if (!validName.success)
      problems.push(`"${name}": ${validName.error.issues[0]?.message}`);
    else if (!config.success)
      problems.push(`"${name}": ${config.error.issues[0]?.message}`);
    else servers[name] = config.data;
  }

  return {
    file,
    servers,
    defines: Object.keys(parsed.data.mcpServers).length > 0,
    hash: contentHash(text),
    error: problems.length > 0 ? problems.join('; ') : undefined,
  };
}

/** Rewrites a file's `mcpServers`, keeping everything else in it. */
export function updateMcpFile(
  file: string,
  update: (servers: Record<string, unknown>) => void,
): void {
  let data: Record<string, unknown> = {};

  if (existsSync(file)) {
    try {
      data = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      throw new Error(`${file} isn't valid JSON. Fix or delete it first.`);
    }

    if (!data || typeof data !== 'object' || Array.isArray(data))
      throw new Error(`${file} isn't a JSON object.`);
  }

  const servers =
    data.mcpServers && typeof data.mcpServers === 'object'
      ? (data.mcpServers as Record<string, unknown>)
      : {};

  update(servers);
  mkdirSync(path.dirname(file), {recursive: true});
  // Replaced whole so a crash can't truncate it; a file that's there keeps its mode (a project's may be shared).
  writeFileAtomic(
    file,
    `${JSON.stringify({...data, mcpServers: servers}, null, 2)}\n`,
    existsSync(file) ? statSync(file).mode & 0o777 : 0o644,
  );
}

export interface ResolvedServer {
  name: string;
  scope: McpScope;
  config: McpServerConfig;
  /** The file and directory that define this server. */
  file: string;
  dir: string;
  disabled: boolean;
}

/** The servers a config file defines. */
export function fileServers(file: McpFile): ResolvedServer[] {
  return Object.entries(file.servers).map(([name, config]) => ({
    name,
    scope: 'global',
    config,
    file: file.file,
    dir: path.dirname(file.file),
    disabled: Boolean(config.disabled),
  }));
}

/** Global entries win name collisions; the first project directory wins among repository files. */
export function mergeServers(
  global: McpFile,
  workspace: readonly McpFile[],
): ResolvedServer[] {
  const merged = new Map<string, ResolvedServer>();
  for (const server of fileServers(global)) merged.set(server.name, server);

  for (const file of workspace) {
    for (const [name, config] of Object.entries(file.servers)) {
      if (merged.has(name)) continue;
      merged.set(name, {
        name,
        scope: 'workspace',
        config,
        file: file.file,
        dir: path.dirname(file.file),
        disabled: Boolean(config.disabled),
      });
    }
  }

  return [...merged.values()];
}

const VAR = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Fills `${NAME}` in every value of a config, or lists the names nothing provides. */
export function expandConfig(
  config: McpServerConfig,
  lookup: (name: string) => string | undefined,
): {config: McpServerConfig; missing: string[]} {
  const missing = new Set<string>();
  const fill = (s: string, isUrl = false) =>
    s.replace(VAR, (_, name: string) => {
      const value = lookup(name);
      if (value === undefined) missing.add(name);

      if (isUrl && value) {
        if (name === 'N8N_INSTANCE_URL') return n8nInstanceUrl(value);
        if (name === 'BROWSERBASE_API_KEY') return encodeURIComponent(value);
        if (s.startsWith(`\${${name}}/`))
          return value.trim().replace(/\/+$/, '');
      }

      return value ?? '';
    });

  const fillAll = (vars?: Record<string, string>) =>
    vars &&
    Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, fill(v)]));

  const expanded: McpServerConfig = {
    ...config,
    command: config.command && fill(config.command),
    args: config.args?.map(arg => fill(arg)),
    env: fillAll(config.env),
    url: config.url && fill(config.url, true),
    headers: fillAll(config.headers),
  };

  return {config: expanded, missing: [...missing]};
}

function contentHash(text: string | undefined): string {
  return createHash('sha256')
    .update(text ?? '')
    .digest('hex');
}

export function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
