import {createHash} from 'node:crypto';

import type {Client} from '@modelcontextprotocol/client';
import {
  frontmatter,
  type LoadedRemoteSkill,
  type RemoteSkillContext,
  type RemoteSkillSource,
  type RemoteSkillSummary,
} from '@n8n-werk/core';
import {z} from 'zod';

import type {Connection} from './manager.ts';

/** Official MCP Skills extension identifier (SEP-2640). */
export const SKILLS_EXTENSION_ID = 'io.modelcontextprotocol/skills';

const SKILL_MD_NAME = 'SKILL.md';
const MAX_SKILL_FILE_BYTES = 100 * 1024;
const MAX_SKILL_PAGES = 50;
const SKILL_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_CACHE_TTL_MS = 60_000;
const MAX_CACHE_TTL_MS = 10 * 60_000;
const MAX_CACHE_ENTRIES = 200;
const SHA256_RE = /^sha256:[0-9a-f]{64}$/;
const SKILL_URI_PREFIX = 'skill://';

const SkillResourceSchema = z
  .object({
    uri: z.string().min(1),
    digest: z.string().regex(SHA256_RE),
    size: z.number().int().nonnegative(),
  })
  .passthrough();

export type McpSkillResource = z.infer<typeof SkillResourceSchema>;

const SkillFrontmatterSchema = z
  .object({
    name: z.string().min(1),
    description: z.string(),
  })
  .passthrough();

const SkillEntrySchema = z
  .object({
    uri: z.string().min(1),
    frontmatter: SkillFrontmatterSchema,
    resources: z.union([z.literal('dynamic'), z.array(SkillResourceSchema)]),
  })
  .passthrough();

export type McpSkillEntry = z.infer<typeof SkillEntrySchema>;

const ListSkillsResultSchema = z
  .object({
    skills: z.array(SkillEntrySchema),
    nextCursor: z.string().optional(),
    ttlMs: z.number().nonnegative().optional(),
    cacheScope: z.enum(['public', 'private']).optional(),
  })
  .passthrough();

const GetSkillResultSchema = z
  .object({
    skill: SkillEntrySchema,
    ttlMs: z.number().nonnegative().optional(),
    cacheScope: z.enum(['public', 'private']).optional(),
  })
  .passthrough();

/** True when the connected server advertises both `resources` and `io.modelcontextprotocol/skills`. */
export function supportsSkillsExtension(client: Client): boolean {
  const caps = client.getServerCapabilities();
  if (!caps?.resources) return false;
  const exts = caps.extensions as Record<string, unknown> | undefined;

  return Boolean(exts && Object.hasOwn(exts, SKILLS_EXTENSION_ID));
}

/** Pages `skills/list` for a server that declared the skills extension. */
export async function listAllSkills(
  client: Client,
): Promise<{skills: McpSkillEntry[]; ttlMs?: number}> {
  if (!supportsSkillsExtension(client)) return {skills: []};

  const all: McpSkillEntry[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let ttlMs: number | undefined;

  for (let pageIndex = 0; pageIndex < MAX_SKILL_PAGES; pageIndex++) {
    const page = await client.request(
      {
        method: 'skills/list',
        params: cursor ? {cursor} : {},
      },
      ListSkillsResultSchema,
      {timeout: SKILL_REQUEST_TIMEOUT_MS},
    );

    all.push(...page.skills);

    if (page.ttlMs !== undefined) {
      ttlMs = ttlMs === undefined ? page.ttlMs : Math.min(ttlMs, page.ttlMs);
    }

    if (!page.nextCursor || seenCursors.has(page.nextCursor)) break;
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  return {skills: all, ...(ttlMs !== undefined ? {ttlMs} : {})};
}

/** Listed name of a remote skill: `<server>:<skillName>`. */
function remoteSkillName(server: string, skillName: string): string {
  return `${server}:${skillName}`;
}

/** Prefix before `SKILL.md` in a valid `skill://.../SKILL.md` URI, or null if invalid. */
function skillRootPrefix(skillMdUri: string): string | null {
  if (!skillMdUri.startsWith(SKILL_URI_PREFIX)) return null;
  const suffix = `/${SKILL_MD_NAME}`;
  if (!skillMdUri.endsWith(suffix)) return null;

  return skillMdUri.slice(0, -SKILL_MD_NAME.length);
}

/**
 * Decodes a resource URI under `rootPrefix` into a safe POSIX relative path,
 * or null if outside the root or containing traversal segments.
 */
function relativeSkillPath(
  rootPrefix: string,
  resourceUri: string,
): string | null {
  if (!resourceUri.startsWith(rootPrefix)) return null;
  const raw = resourceUri.slice(rootPrefix.length);
  if (!raw) return null;
  const segments = raw.split('/');
  const decoded: string[] = [];

  for (const seg of segments) {
    if (!seg) return null;
    let part: string;

    try {
      part = decodeURIComponent(seg);
    } catch {
      return null;
    }

    if (
      !part ||
      part === '.' ||
      part === '..' ||
      part.includes('/') ||
      part.includes('\\') ||
      part.includes('\0')
    ) {
      return null;
    }

    decoded.push(part);
  }

  return decoded.join('/');
}

interface ParsedSkillManifest {
  skillMd: McpSkillResource;
  filesByRelPath: Map<string, McpSkillResource>;
  supportingPaths: string[];
  approvalKey: string;
}

function parseManifest(
  server: string,
  entry: McpSkillEntry,
): {manifest: ParsedSkillManifest} | {error: string} {
  if (entry.resources === 'dynamic') {
    return {
      error: `Skill "${entry.frontmatter.name}" from ${server} uses dynamic resources, which cannot be content-verified and are not allowed.`,
    };
  }

  const root = skillRootPrefix(entry.uri);

  if (!root) {
    return {
      error: `Skill "${entry.frontmatter.name}" from ${server} has an invalid SKILL.md URI: ${entry.uri}`,
    };
  }

  let skillMd: McpSkillResource | undefined;
  const filesByRelPath = new Map<string, McpSkillResource>();

  for (const res of entry.resources) {
    if (res.size > MAX_SKILL_FILE_BYTES) {
      return {
        error: `Skill "${entry.frontmatter.name}" from ${server} declares a file exceeding the ${MAX_SKILL_FILE_BYTES} byte limit (${res.uri}).`,
      };
    }

    const rel = relativeSkillPath(root, res.uri);

    if (!rel) {
      return {
        error: `Skill "${entry.frontmatter.name}" from ${server} declares a resource outside its root: ${res.uri}`,
      };
    }

    if (rel === SKILL_MD_NAME && res.uri === entry.uri) {
      skillMd = res;
    } else {
      filesByRelPath.set(rel, res);
    }
  }

  if (!skillMd) {
    return {
      error: `Skill "${entry.frontmatter.name}" from ${server} does not list its SKILL.md resource (${entry.uri}).`,
    };
  }

  const manifestHash = createHash('sha256');
  const sorted = [...entry.resources].sort((a, b) =>
    a.uri.localeCompare(b.uri),
  );

  for (const r of sorted) {
    manifestHash.update(`${r.uri}\0${r.digest}\0${r.size}\n`);
  }

  const supportingPaths = [...filesByRelPath.keys()].sort((a, b) =>
    a.localeCompare(b),
  );

  return {
    manifest: {
      skillMd,
      filesByRelPath,
      supportingPaths,
      approvalKey: `${server}\0${entry.uri}\0${manifestHash.digest('hex')}`,
    },
  };
}

function sha256Digest(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function decodeVerifiedText(
  resource: McpSkillResource,
  contents: Array<{uri: string; text?: string; blob?: string}>,
  server: string,
): {text: string} | {error: string} {
  const item = contents.find(c => c.uri === resource.uri) ?? contents[0];

  if (!item) {
    return {
      error: `Server ${server} returned no content for ${resource.uri}.`,
    };
  }

  let bytes: Buffer;
  let text: string;

  if (typeof item.text === 'string') {
    bytes = Buffer.from(item.text, 'utf8');
    text = item.text;
  } else if (typeof item.blob === 'string') {
    bytes = Buffer.from(item.blob, 'base64');

    if (bytes.includes(0)) {
      return {
        error: `Resource ${resource.uri} from ${server} is binary and cannot be read as text.`,
      };
    }

    text = bytes.toString('utf8');
  } else {
    return {
      error: `Server ${server} returned unsupported content for ${resource.uri}.`,
    };
  }

  if (bytes.byteLength > MAX_SKILL_FILE_BYTES) {
    return {
      error: `Resource ${resource.uri} from ${server} exceeds the ${MAX_SKILL_FILE_BYTES} byte limit.`,
    };
  }

  if (bytes.byteLength !== resource.size) {
    return {
      error: `Size mismatch for ${resource.uri} from ${server}: expected ${resource.size} bytes, got ${bytes.byteLength}.`,
    };
  }

  const actualDigest = sha256Digest(bytes);

  if (actualDigest !== resource.digest) {
    return {
      error: `Digest mismatch for ${resource.uri} from ${server}: expected ${resource.digest}, got ${actualDigest}.`,
    };
  }

  return {text};
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

class MemoryTtlCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();

  get(key: string): T | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;

    if (Date.now() >= hit.expiresAt) {
      this.entries.delete(key);

      return undefined;
    }

    return hit.value;
  }

  set(key: string, value: T, ttlMs: number | undefined): void {
    const effective =
      ttlMs === undefined
        ? DEFAULT_CACHE_TTL_MS
        : Math.min(ttlMs, MAX_CACHE_TTL_MS);

    if (effective <= 0) return;

    if (this.entries.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }

    this.entries.set(key, {value, expiresAt: Date.now() + effective});
  }
}

export type RunWithClient = <T>(
  conn: Connection,
  ctx: RemoteSkillContext,
  fn: (client: Client) => Promise<T>,
) => Promise<{ok: true; value: T} | {ok: false; error: string}>;

/**
 * Live `RemoteSkillSource` backed by the session's connected MCP servers.
 * Memory-only cache, same-origin reads, strict SHA-256 / size / frontmatter checks.
 */
export class McpSkillSource implements RemoteSkillSource {
  private readonly fileCache = new MemoryTtlCache<string>();
  private readonly entryByUri = new MemoryTtlCache<{
    entry: McpSkillEntry;
    ttlMs?: number;
  }>();

  private readonly refreshing = new WeakMap<Connection, Promise<void>>();

  constructor(
    private readonly connections: () => Connection[],
    private readonly runWithClient: RunWithClient,
  ) {}

  private async maybeRefreshList(conn: Connection): Promise<void> {
    if (
      conn.state !== 'connected' ||
      !conn.skillsExtension ||
      !conn.client ||
      conn.skillsTtlMs === undefined
    ) {
      return;
    }

    const age = Date.now() - (conn.skillsFetchedAt ?? 0);
    if (conn.skillsTtlMs > 0 && age < conn.skillsTtlMs) return;

    let inflight = this.refreshing.get(conn);

    if (!inflight) {
      const client = conn.client;
      inflight = (async () => {
        try {
          const listed = await listAllSkills(client);
          conn.skills = listed.skills;
          conn.skillsTtlMs = listed.ttlMs;
          conn.skillsFetchedAt = Date.now();
        } catch {
          // Keep previous list on transient refresh failure.
        }
      })().finally(() => {
        if (this.refreshing.get(conn) === inflight) {
          this.refreshing.delete(conn);
        }
      });

      this.refreshing.set(conn, inflight);
    }

    await inflight;
  }

  listCached(): RemoteSkillSummary[] {
    const out: RemoteSkillSummary[] = [];

    for (const conn of this.connections()) {
      if (conn.state !== 'connected' || !conn.skillsExtension) continue;

      for (const entry of conn.skills) {
        if (entry.resources === 'dynamic') continue;

        out.push({
          name: remoteSkillName(conn.server, entry.frontmatter.name),
          description: entry.frontmatter.description,
          server: conn.server,
          uri: entry.uri,
          label: ` (from ${conn.server})`,
        });
      }
    }

    return out;
  }

  async list(): Promise<RemoteSkillSummary[]> {
    const conns = this.connections();
    await Promise.all(conns.map(c => this.maybeRefreshList(c)));

    return this.listCached();
  }

  async load(
    asked: string,
    ctx: RemoteSkillContext,
  ): Promise<{skill: LoadedRemoteSkill} | {notFound: true} | {error: string}> {
    const resolved = await this.resolveEntry(asked, ctx);
    if ('notFound' in resolved || 'error' in resolved) return resolved;

    const {conn, entry, ttlMs} = resolved;
    const parsed = parseManifest(conn.server, entry);
    if ('error' in parsed) return parsed;
    const {manifest} = parsed;

    const textRes = await this.fetchVerifiedFile(
      conn,
      manifest.skillMd,
      ttlMs,
      ctx,
    );

    if ('error' in textRes) return textRes;

    const fm = frontmatter(textRes.text);

    if (!fm?.fields.name || !fm.fields.description) {
      return {
        error: `Skill "${entry.frontmatter.name}" from ${conn.server} has invalid SKILL.md frontmatter (missing name or description).`,
      };
    }

    if (fm.fields.name !== entry.frontmatter.name) {
      return {
        error: `Skill frontmatter name mismatch from ${conn.server}: listed as "${entry.frontmatter.name}", SKILL.md says "${fm.fields.name}".`,
      };
    }

    return {
      skill: {
        name: remoteSkillName(conn.server, entry.frontmatter.name),
        server: conn.server,
        uri: entry.uri,
        description: fm.fields.description,
        approvalKey: manifest.approvalKey,
        instructions: fm.body.trim(),
        files: manifest.supportingPaths,
      },
    };
  }

  async readFile(
    asked: string,
    file: string,
    ctx: RemoteSkillContext,
  ): Promise<
    | {content: string; name: string; server: string; approvalKey: string}
    | {notFound: true}
    | {error: string}
  > {
    const resolved = await this.resolveEntry(asked, ctx);
    if ('notFound' in resolved || 'error' in resolved) return resolved;

    const {conn, entry, ttlMs} = resolved;
    const parsed = parseManifest(conn.server, entry);
    if ('error' in parsed) return parsed;
    const {manifest} = parsed;

    const normalized = file.replace(/^\.\//, '');

    if (
      !normalized ||
      normalized.startsWith('/') ||
      normalized.includes('\\') ||
      normalized.split('/').some(s => !s || s === '.' || s === '..')
    ) {
      return {
        error: `${file} is outside skill ${remoteSkillName(conn.server, entry.frontmatter.name)}'s folder.`,
      };
    }

    const resource = manifest.filesByRelPath.get(normalized);

    if (!resource) {
      return {
        error: `Skill ${remoteSkillName(conn.server, entry.frontmatter.name)} has no declared file ${file}.`,
      };
    }

    if (ctx.isApproved && !ctx.isApproved(manifest.approvalKey)) {
      return {
        error: `Load and approve skill "${remoteSkillName(conn.server, entry.frontmatter.name)}" before reading its supporting file "${file}".`,
      };
    }

    const textRes = await this.fetchVerifiedFile(conn, resource, ttlMs, ctx);
    if ('error' in textRes) return textRes;

    return {
      content: textRes.text,
      name: remoteSkillName(conn.server, entry.frontmatter.name),
      server: conn.server,
      approvalKey: manifest.approvalKey,
    };
  }

  private async resolveEntry(
    asked: string,
    ctx: RemoteSkillContext,
  ): Promise<
    | {conn: Connection; entry: McpSkillEntry; ttlMs?: number}
    | {notFound: true}
    | {error: string}
  > {
    const colon = asked.indexOf(':');
    if (colon <= 0) return {notFound: true};
    const serverName = asked.slice(0, colon);
    const rest = asked.slice(colon + 1);

    const conn = this.connections().find(c => c.server === serverName);
    if (!conn) return {notFound: true};

    if (conn.state !== 'connected') {
      return {error: `The ${serverName} MCP server isn't connected.`};
    }

    if (!conn.skillsExtension) {
      return {
        error: `The ${serverName} MCP server does not support the MCP skills extension.`,
      };
    }

    // Unlisted skill URI fallback: "<server>:skill://..."
    if (rest.startsWith(SKILL_URI_PREFIX)) {
      const cacheKey = `${serverName}\0${rest}`;
      const cached = this.entryByUri.get(cacheKey);

      if (cached) {
        return {conn, entry: cached.entry, ttlMs: cached.ttlMs};
      }

      const listed = conn.skills.find(s => s.uri === rest);

      if (listed) {
        return {conn, entry: listed, ttlMs: conn.skillsTtlMs};
      }

      const got = await this.runWithClient(conn, ctx, client =>
        client.request(
          {method: 'skills/get', params: {uri: rest}},
          GetSkillResultSchema,
          {signal: ctx.signal, timeout: SKILL_REQUEST_TIMEOUT_MS},
        ),
      );

      if (!got.ok) return {error: got.error};

      this.entryByUri.set(
        cacheKey,
        {entry: got.value.skill, ttlMs: got.value.ttlMs},
        got.value.ttlMs,
      );

      return {conn, entry: got.value.skill, ttlMs: got.value.ttlMs};
    }

    await this.maybeRefreshList(conn);
    const found = conn.skills.find(s => s.frontmatter.name === rest);
    if (!found) return {notFound: true};

    return {conn, entry: found, ttlMs: conn.skillsTtlMs};
  }

  private async fetchVerifiedFile(
    conn: Connection,
    resource: McpSkillResource,
    ttlMs: number | undefined,
    ctx: RemoteSkillContext,
  ): Promise<{text: string} | {error: string}> {
    const cacheKey = `${conn.server}\0${resource.uri}\0${resource.digest}`;
    const cached = this.fileCache.get(cacheKey);
    if (cached !== undefined) return {text: cached};

    const res = await this.runWithClient(conn, ctx, client =>
      client.readResource(
        {uri: resource.uri},
        {signal: ctx.signal, timeout: SKILL_REQUEST_TIMEOUT_MS},
      ),
    );

    if (!res.ok) return {error: res.error};

    const decoded = decodeVerifiedText(
      resource,
      res.value.contents as Array<{uri: string; text?: string; blob?: string}>,
      conn.server,
    );

    if ('error' in decoded) return decoded;

    this.fileCache.set(cacheKey, decoded.text, ttlMs);

    return decoded;
  }
}
