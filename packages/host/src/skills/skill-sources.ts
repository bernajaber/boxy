import {execFile} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';

import {parseSkill, scanSkills, type SkillRoot} from '@n8n-werk/core';
import type {
  AddSkillSourceInput,
  DetectedSkillSource,
  InspectSkillRepoResult,
  SkillSourceEntry,
  SkillSourcePlugin,
  SkillSourceSkill,
  SkillSourcesView,
  UpdateSkillSourceInput,
} from '@n8n-werk/protocol';
import {commandEnv} from '@n8n-werk/sandbox';
import {z} from 'zod';

import {JsonFile} from '../stores/json-file';

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 60_000;
const BUILTIN_GLOBAL_ID = 'builtin-global';

const StoredSourceSchema = z.object({
  id: z.string(),
  kind: z.enum(['git', 'folder']),
  name: z.string(),
  /** For git: clone URL. For folder: absolute path on disk. */
  target: z.string(),
  /** Display subtitle (repo shorthand/host or tilde path). */
  detail: z.string(),
  enabled: z.boolean(),
  enabledPlugins: z.array(z.string()).optional(),
  lastSyncedAt: z.string().optional(),
  error: z.string().optional(),
  detected: z.boolean().optional(),
});

const StoredConfigSchema = z.object({
  sources: z.array(StoredSourceSchema).default([]),
  dismissedDetected: z.array(z.string()).default([]),
});

type StoredSource = z.infer<typeof StoredSourceSchema>;
type StoredConfig = z.infer<typeof StoredConfigSchema>;

export interface ParsedRepoUrl {
  cloneUrl: string;
  sshFallback?: string;
  displayName: string;
  detail: string;
}

/**
 * Parses a git repository URL or GitHub shorthand (e.g. `n8n-io/n8n-agent-skills`,
 * `https://github.com/owner/repo`, `git@github.com:owner/repo.git`, or `file:///...`).
 */
export function parseRepoUrl(raw: string): ParsedRepoUrl {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('Enter a repository URL or owner/repo.');

  // Local file:// URL or absolute local git path (handy for testing & local bare repos)
  if (trimmed.startsWith('file://') || path.isAbsolute(trimmed)) {
    const clean = trimmed.replace(/\.git$/, '');
    const base = path.basename(clean) || 'repository';

    return {
      cloneUrl: trimmed,
      displayName: base,
      detail: trimmed,
    };
  }

  // SSH URL: git@host:owner/repo(.git)
  const sshMatch = /^git@([^:]+):(.+?)(?:\.git)?$/.exec(trimmed);

  if (sshMatch) {
    const host = sshMatch[1]!;
    const repoPath = sshMatch[2]!.replace(/^\/+|\/+$/g, '');
    const parts = repoPath.split('/').filter(Boolean);
    const displayName =
      parts.length >= 2
        ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
        : repoPath;

    return {
      cloneUrl: trimmed,
      displayName,
      detail: `${host}/${repoPath}`,
    };
  }

  // HTTPS / HTTP / SSH scheme URL
  if (/^(https?|ssh):\/\//i.test(trimmed)) {
    let parsed: URL;

    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error('Invalid repository URL.');
    }

    const rawParts = parsed.pathname
      .replace(/^\/+|\/+$/g, '')
      .split('/')
      .filter(Boolean);

    if (rawParts.length < 2) {
      throw new Error('Repository URL must include owner and repository name.');
    }

    // Strip GitHub /tree/<branch>/... or /blob/... suffixes
    const owner = rawParts[0]!;
    const repo = rawParts[1]!.replace(/\.git$/, '');
    const displayName = `${owner}/${repo}`;
    const isGitHub = parsed.hostname === 'github.com';
    const cloneUrl = `${parsed.protocol}//${parsed.host}/${owner}/${repo}.git`;

    return {
      cloneUrl,
      ...(isGitHub && {sshFallback: `git@github.com:${owner}/${repo}.git`}),
      displayName,
      detail: `${parsed.host}/${displayName}`,
    };
  }

  // Shorthand: owner/repo (assumes GitHub)
  const shortMatch = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(
    trimmed,
  );

  if (shortMatch) {
    const owner = shortMatch[1]!;
    const repo = shortMatch[2]!;
    const displayName = `${owner}/${repo}`;

    return {
      cloneUrl: `https://github.com/${displayName}.git`,
      sshFallback: `git@github.com:${displayName}.git`,
      displayName,
      detail: `github.com/${displayName}`,
    };
  }

  throw new Error(
    'Enter a GitHub shorthand (owner/repo) or a full HTTPS/SSH git URL.',
  );
}

/** Formats a local folder path into a readable source name (strips trailing /skills or /.agents/skills). */
export function formatFolderName(folderPath: string): string {
  const cleaned = folderPath.replace(/\/+$/, '');
  const parts = cleaned.split(path.sep).filter(Boolean);
  if (parts.length === 0) return folderPath;
  const last = parts[parts.length - 1]!;

  if (last.toLowerCase() === 'skills' && parts.length >= 2) {
    const parent = parts[parts.length - 2]!;
    if (parent === '.claude') return 'Claude Code';
    if (parent === '.codex') return 'Codex';
    if (parent === '.cursor') return 'Cursor';
    if (parent === 'opencode') return 'opencode';

    if (parent === '.agents' && parts.length >= 3) {
      return parts[parts.length - 3]!;
    }

    return parent.replace(/^\./, '');
  }

  return last;
}

function tildePath(p: string, homeDir: string): string {
  return p === homeDir || p.startsWith(homeDir + path.sep)
    ? `~${p.slice(homeDir.length)}`
    : p;
}

function expandHome(p: string, homeDir: string): string {
  if (p === '~') return homeDir;

  if (p.startsWith('~/') || p.startsWith(`~${path.sep}`)) {
    return path.join(homeDir, p.slice(2));
  }

  return path.resolve(p);
}

async function runGit(args: string[], cwd?: string): Promise<string> {
  try {
    const {stdout} = await execFileAsync('git', args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      env: {...commandEnv(process.env), GIT_TERMINAL_PROMPT: '0'},
    });

    return stdout.trim();
  } catch (err) {
    const e = err as {stderr?: string; message?: string};
    const msg = (e.stderr || e.message || 'git command failed').trim();
    throw new Error(msg.split('\n').slice(0, 3).join(' '));
  }
}

async function cloneRepo(
  cloneUrl: string,
  destDir: string,
  sshFallback?: string,
): Promise<string> {
  await mkdir(path.dirname(destDir), {recursive: true});
  await rm(destDir, {recursive: true, force: true});

  try {
    await runGit([
      'clone',
      '--depth',
      '1',
      '--single-branch',
      cloneUrl,
      destDir,
    ]);

    return cloneUrl;
  } catch (firstErr) {
    if (!sshFallback || sshFallback === cloneUrl) throw firstErr;
    await rm(destDir, {recursive: true, force: true});

    try {
      await runGit([
        'clone',
        '--depth',
        '1',
        '--single-branch',
        sshFallback,
        destDir,
      ]);

      return sshFallback;
    } catch {
      throw firstErr;
    }
  }
}

async function syncRepo(repoDir: string): Promise<void> {
  await runGit(['fetch', '--depth', '1', 'origin'], repoDir);
  await runGit(['reset', '--hard', 'FETCH_HEAD'], repoDir);
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function scanSkillDir(
  dir: string,
  plugin?: string,
): Promise<SkillSourceSkill[]> {
  let entries: string[];

  try {
    entries = (await readdir(dir)).filter(e => !e.startsWith('.')).sort();
  } catch {
    return [];
  }

  const skills: SkillSourceSkill[] = [];

  for (const entry of entries) {
    const file = path.join(dir, entry, 'SKILL.md');
    let text: string;

    try {
      text = await readFile(file, 'utf8');
    } catch {
      continue;
    }

    const parsed = parseSkill(text, entry);
    if ('error' in parsed) continue;
    skills.push({
      name: parsed.name,
      description: parsed.description,
      ...(plugin ? {plugin} : {}),
    });
  }

  return skills;
}

interface DiscoveredPlugin extends SkillSourcePlugin {
  skillDir: string;
}

interface DiscoveredContents {
  plugins: DiscoveredPlugin[];
  skills: SkillSourceSkill[];
  /** Skill directories containing <skill>/SKILL.md folders (for flat sources). */
  skillDirs: string[];
}

function safeResolveWithin(base: string, rel: string): string | null {
  const resolved = path.resolve(base, rel);
  const relPath = path.relative(base, resolved);
  if (relPath.startsWith('..') || path.isAbsolute(relPath)) return null;

  return resolved;
}

async function readJsonSafe(
  file: string,
): Promise<Record<string, unknown> | null> {
  try {
    const raw = JSON.parse(await readFile(file, 'utf8')) as unknown;

    return raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function discoverPluginDir(
  pluginDir: string,
  fallbackId: string,
  fallbackName?: string,
  fallbackDesc?: string,
): Promise<DiscoveredPlugin | null> {
  if (!(await isDir(pluginDir))) return null;

  const meta =
    (await readJsonSafe(
      path.join(pluginDir, '.claude-plugin', 'plugin.json'),
    )) ?? (await readJsonSafe(path.join(pluginDir, 'plugin.json')));

  const id = fallbackId;
  const name =
    (typeof meta?.name === 'string' && meta.name.trim()) ||
    fallbackName ||
    fallbackId;

  const description =
    (typeof meta?.description === 'string' && meta.description.trim()) ||
    fallbackDesc ||
    '';

  const nestedSkillsDir = path.join(pluginDir, 'skills');
  const hasNested = await isDir(nestedSkillsDir);
  const skillDir = hasNested ? nestedSkillsDir : pluginDir;
  const skills = await scanSkillDir(skillDir, name);

  return {id, name, description, skills, skillDir};
}

/**
 * Inspects a cloned git repo or local folder and discovers either a plugin marketplace layout
 * (.claude-plugin/marketplace.json, .agents/plugins/marketplace.json, or plugins/*) or a flat
 * skills directory (.agents/skills, skills/, or direct <skill>/SKILL.md folders).
 */
export async function discoverSourceContents(
  rootDir: string,
): Promise<DiscoveredContents> {
  // 1. Check marketplace manifest (.claude-plugin/marketplace.json or .agents/plugins/marketplace.json)
  const manifestCandidates = [
    path.join(rootDir, '.claude-plugin', 'marketplace.json'),
    path.join(rootDir, '.agents', 'plugins', 'marketplace.json'),
  ];

  for (const manifestPath of manifestCandidates) {
    const manifest = await readJsonSafe(manifestPath);
    if (!manifest || !Array.isArray(manifest.plugins)) continue;

    const plugins: DiscoveredPlugin[] = [];

    for (const raw of manifest.plugins) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = raw as Record<string, unknown>;
      const source = typeof entry.source === 'string' ? entry.source : null;
      const name = typeof entry.name === 'string' ? entry.name.trim() : '';
      if (!source || !name) continue;
      const pluginDir = safeResolveWithin(rootDir, source);
      if (!pluginDir) continue;
      const desc =
        typeof entry.description === 'string' ? entry.description.trim() : '';

      const discovered = await discoverPluginDir(pluginDir, name, name, desc);

      if (discovered && discovered.skills.length > 0) {
        plugins.push(discovered);
      }
    }

    if (plugins.length > 0) {
      return {
        plugins,
        skills: plugins.flatMap(p => p.skills),
        skillDirs: [],
      };
    }
  }

  // 2. Check plugins/ directory without manifest
  const pluginsDir = path.join(rootDir, 'plugins');

  if (await isDir(pluginsDir)) {
    let subdirs: string[] = [];

    try {
      subdirs = (await readdir(pluginsDir))
        .filter(e => !e.startsWith('.'))
        .sort();
    } catch {
      subdirs = [];
    }

    const plugins: DiscoveredPlugin[] = [];

    for (const sub of subdirs) {
      const discovered = await discoverPluginDir(
        path.join(pluginsDir, sub),
        sub,
      );

      if (discovered && discovered.skills.length > 0) {
        plugins.push(discovered);
      }
    }

    if (plugins.length > 0) {
      return {
        plugins,
        skills: plugins.flatMap(p => p.skills),
        skillDirs: [],
      };
    }
  }

  // 3. Flat skills directories
  const flatCandidates = [
    path.join(rootDir, '.agents', 'skills'),
    path.join(rootDir, 'skills'),
    rootDir,
  ];

  for (const candidate of flatCandidates) {
    if (!(await isDir(candidate))) continue;
    const skills = await scanSkillDir(candidate);

    if (skills.length > 0) {
      return {plugins: [], skills, skillDirs: [candidate]};
    }
  }

  return {plugins: [], skills: [], skillDirs: []};
}

interface DetectedCandidate {
  id: string;
  name: string;
  relParts: string[];
}

const DETECTED_CANDIDATES: readonly DetectedCandidate[] = [
  {id: 'detected-claude', name: 'Claude Code', relParts: ['.claude', 'skills']},
  {id: 'detected-codex', name: 'Codex', relParts: ['.codex', 'skills']},
  {id: 'detected-cursor', name: 'Cursor', relParts: ['.cursor', 'skills']},
  {
    id: 'detected-opencode',
    name: 'opencode',
    relParts: ['.config', 'opencode', 'skills'],
  },
];

async function canonicalPath(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return path.resolve(p);
  }
}

export class SkillSourcesService {
  private readonly file: JsonFile<StoredConfig>;
  private readonly reposDir: string;
  private config: StoredConfig;

  constructor(
    readonly dataDir: string,
    readonly homeDir = os.homedir(),
    private readonly onChange?: () => void,
  ) {
    this.file = new JsonFile<StoredConfig>(
      path.join(dataDir, 'skill-sources.json'),
      () => ({sources: [], dismissedDetected: []}),
      {parse: raw => StoredConfigSchema.parse(raw)},
    );

    this.reposDir = path.join(dataDir, 'skill-sources');
    this.config = this.file.read();
  }

  private save(): void {
    this.file.write(this.config, 2);
    this.onChange?.();
  }

  private repoDir(id: string): string {
    return path.join(this.reposDir, id);
  }

  private stagingDir(cloneUrl: string): string {
    const hash = createHash('sha256')
      .update(cloneUrl)
      .digest('hex')
      .slice(0, 12);

    return path.join(this.reposDir, `.staging-${hash}`);
  }

  /**
   * Clones (or refreshes) a repository into a staging directory and returns its discovered plugins
   * and skills so the user can pick plugins before adding it as a source.
   */
  async inspectRepo(rawUrl: string): Promise<InspectSkillRepoResult> {
    const parsed = parseRepoUrl(rawUrl);
    const stage = this.stagingDir(parsed.cloneUrl);
    const winningUrl = await cloneRepo(
      parsed.cloneUrl,
      stage,
      parsed.sshFallback,
    );

    const contents = await discoverSourceContents(stage);

    return {
      name: parsed.displayName,
      url: rawUrl.trim(),
      cloneUrl: winningUrl,
      plugins: contents.plugins.map(({id, name, description, skills}) => ({
        id,
        name,
        description,
        skills,
      })),
      skills: contents.skills,
    };
  }

  async addSource(input: AddSkillSourceInput): Promise<SkillSourcesView> {
    if (input.kind === 'git') {
      const parsed = parseRepoUrl(input.url);
      const existing = this.config.sources.find(
        s =>
          s.kind === 'git' &&
          (s.target === parsed.cloneUrl ||
            s.target === parsed.sshFallback ||
            s.name === parsed.displayName),
      );

      if (existing) {
        throw new Error(`"${existing.name}" is already in your skill sources.`);
      }

      const id = `git-${randomUUID().slice(0, 8)}`;
      const dest = this.repoDir(id);
      const stage = this.stagingDir(parsed.cloneUrl);

      let winningUrl = parsed.cloneUrl;

      if (existsSync(stage)) {
        await mkdir(this.reposDir, {recursive: true});
        await rm(dest, {recursive: true, force: true});
        await rename(stage, dest);

        // Check actual origin remote URL in case sshFallback won during inspectRepo
        try {
          const origin = await runGit(['remote', 'get-url', 'origin'], dest);
          if (origin) winningUrl = origin;
        } catch {
          // Keep parsed.cloneUrl
        }
      } else {
        winningUrl = await cloneRepo(parsed.cloneUrl, dest, parsed.sshFallback);
      }

      const contents = await discoverSourceContents(dest);
      const enabledPlugins =
        contents.plugins.length > 0
          ? (input.enabledPlugins ?? contents.plugins.map(p => p.id))
          : undefined;

      const entry: StoredSource = {
        id,
        kind: 'git',
        name: input.name?.trim() || parsed.displayName,
        target: winningUrl,
        detail: parsed.detail,
        enabled: true,
        ...(enabledPlugins ? {enabledPlugins} : {}),
        lastSyncedAt: new Date().toISOString(),
      };

      this.config.sources.push(entry);
      this.save();

      return this.view();
    }

    // Folder source
    const resolved = expandHome(input.path.trim(), this.homeDir);

    if (!(await isDir(resolved))) {
      throw new Error(`Folder not found: ${tildePath(resolved, this.homeDir)}`);
    }

    const canon = await canonicalPath(resolved);
    const builtinCanon = await canonicalPath(
      path.join(this.homeDir, '.agents', 'skills'),
    );

    if (canon === builtinCanon) {
      throw new Error('~/.agents/skills is already included by default.');
    }

    for (const s of this.config.sources) {
      if (s.kind === 'folder' && (await canonicalPath(s.target)) === canon) {
        throw new Error(`"${s.name}" is already in your skill sources.`);
      }
    }

    const id = `dir-${randomUUID().slice(0, 8)}`;
    const entry: StoredSource = {
      id,
      kind: 'folder',
      name: input.name?.trim() || formatFolderName(resolved),
      target: resolved,
      detail: tildePath(resolved, this.homeDir),
      enabled: true,
      ...(input.detected ? {detected: true} : {}),
    };

    this.config.sources.push(entry);
    this.save();

    return this.view();
  }

  async updateSource(input: UpdateSkillSourceInput): Promise<SkillSourcesView> {
    const source = this.config.sources.find(s => s.id === input.id);
    if (!source) throw new Error('Skill source not found.');

    if (input.enabled !== undefined) source.enabled = input.enabled;

    if (input.enabledPlugins !== undefined) {
      source.enabledPlugins = [...new Set(input.enabledPlugins)];
    }

    this.save();

    return this.view();
  }

  async removeSource(id: string): Promise<SkillSourcesView> {
    if (id === BUILTIN_GLOBAL_ID) {
      throw new Error('The default ~/.agents/skills folder cannot be removed.');
    }

    const idx = this.config.sources.findIndex(s => s.id === id);
    if (idx === -1) return this.view();
    const [removed] = this.config.sources.splice(idx, 1);
    this.save();

    if (removed?.kind === 'git') {
      await rm(this.repoDir(removed.id), {recursive: true, force: true}).catch(
        () => undefined,
      );
    }

    return this.view();
  }

  async syncSource(id?: string): Promise<SkillSourcesView> {
    const targets = id
      ? this.config.sources.filter(s => s.id === id && s.kind === 'git')
      : this.config.sources.filter(s => s.kind === 'git' && s.enabled);

    await Promise.all(
      targets.map(async source => {
        const dir = this.repoDir(source.id);

        try {
          if (await isDir(dir)) {
            await syncRepo(dir);
          } else {
            await cloneRepo(source.target, dir);
          }

          source.lastSyncedAt = new Date().toISOString();
          delete source.error;
        } catch (err) {
          source.error = err instanceof Error ? err.message : String(err);
        }
      }),
    );

    this.save();

    return this.view();
  }

  async dismissDetected(id: string): Promise<SkillSourcesView> {
    if (!this.config.dismissedDetected.includes(id)) {
      this.config.dismissedDetected.push(id);
      this.save();
    }

    return this.view();
  }

  /**
   * Extra global `SkillRoot` entries for all currently enabled skill sources, ready to pass to
   * `skillRoots()` / `scanSkills()` / `skillsForSession()`.
   */
  async extraRoots(): Promise<SkillRoot[]> {
    const roots: SkillRoot[] = [];

    for (const source of this.config.sources) {
      if (!source.enabled) continue;
      const dir =
        source.kind === 'git' ? this.repoDir(source.id) : source.target;

      if (!(await isDir(dir))) continue;

      const contents = await discoverSourceContents(dir);

      if (contents.plugins.length > 0) {
        const enabledSet = source.enabledPlugins
          ? new Set(source.enabledPlugins)
          : null;

        for (const plugin of contents.plugins) {
          if (enabledSet && !enabledSet.has(plugin.id)) continue;
          roots.push({
            dir: plugin.skillDir,
            scope: 'global',
            label: source.name,
            namespace: plugin.id,
          });
        }
      } else {
        for (const skillDir of contents.skillDirs) {
          roots.push({
            dir: skillDir,
            scope: 'global',
            label: source.name,
          });
        }
      }
    }

    return roots;
  }

  /** Bind exactly the directories load_skill reports, never a source root (which can even be home or /tmp). */
  async globalSkillDirs(): Promise<string[]> {
    const skills = await scanSkills(
      [],
      this.homeDir,
      undefined,
      undefined,
      undefined,
      await this.extraRoots(),
    );

    const dirs = new Set<string>();
    const protectedPaths = await Promise.all(
      [this.homeDir, this.dataDir, os.tmpdir(), '/tmp'].map(canonicalPath),
    );

    for (const skill of skills.values()) {
      try {
        // Resolve the directory, not SKILL.md: a linked manifest must not grant its target's parent.
        const dir = await realpath(path.dirname(skill.file));

        if (
          dir === '/' ||
          protectedPaths.some(p => p === dir || p.startsWith(dir + path.sep))
        )
          continue;
        if ((await lstat(path.join(dir, 'SKILL.md'))).isFile()) dirs.add(dir);
      } catch {
        // A source may have disappeared since discovery. Never bind an unresolved fallback.
      }
    }

    return [...dirs];
  }

  /** Full UI view of configured sources (plus built-in ~/.agents/skills) and auto-detected local setups. */
  async view(): Promise<SkillSourcesView> {
    const globalDir = path.join(this.homeDir, '.agents', 'skills');
    const globalSkills = await scanSkillDir(globalDir);

    const builtInEntry: SkillSourceEntry = {
      id: BUILTIN_GLOBAL_ID,
      kind: 'folder',
      name: 'Global skills',
      detail: '~/.agents/skills',
      target: globalDir,
      enabled: true,
      builtIn: true,
      skills: globalSkills,
    };

    const configuredEntries = await Promise.all(
      this.config.sources.map(async (source): Promise<SkillSourceEntry> => {
        const dir =
          source.kind === 'git' ? this.repoDir(source.id) : source.target;

        const exists = await isDir(dir);

        if (!exists) {
          return {
            id: source.id,
            kind: source.kind,
            name: source.name,
            detail: source.detail,
            target: source.target,
            enabled: source.enabled,
            ...(source.enabledPlugins && {
              enabledPlugins: source.enabledPlugins,
            }),
            ...(source.lastSyncedAt && {lastSyncedAt: source.lastSyncedAt}),
            ...(source.detected && {detected: source.detected}),
            error:
              source.error ??
              (source.kind === 'git'
                ? 'Repository not cloned yet. Click Sync to fetch.'
                : 'Folder not found on disk.'),
            skills: [],
          };
        }

        const contents = await discoverSourceContents(dir);
        const plugins: SkillSourcePlugin[] | undefined =
          contents.plugins.length > 0
            ? contents.plugins.map(({id, name, description, skills}) => ({
                id,
                name,
                description,
                skills,
              }))
            : undefined;

        let activeSkills: SkillSourceSkill[];

        if (plugins) {
          const enabledSet = source.enabledPlugins
            ? new Set(source.enabledPlugins)
            : null;

          activeSkills = plugins
            .filter(p => !enabledSet || enabledSet.has(p.id))
            .flatMap(p => p.skills);
        } else {
          activeSkills = contents.skills;
        }

        return {
          id: source.id,
          kind: source.kind,
          name: source.name,
          detail: source.detail,
          target: source.target,
          enabled: source.enabled,
          ...(source.enabledPlugins && {enabledPlugins: source.enabledPlugins}),
          ...(plugins && {plugins}),
          skills: activeSkills,
          ...(source.lastSyncedAt && {lastSyncedAt: source.lastSyncedAt}),
          ...(source.error && {error: source.error}),
          ...(source.detected && {detected: source.detected}),
        };
      }),
    );

    // Scan auto-detected local sources
    const configuredFolderCanons = new Set<string>([
      await canonicalPath(globalDir),
    ]);

    for (const s of this.config.sources) {
      if (s.kind === 'folder') {
        configuredFolderCanons.add(await canonicalPath(s.target));
      }
    }

    const dismissed = new Set(this.config.dismissedDetected);
    const detected: DetectedSkillSource[] = [];

    for (const cand of DETECTED_CANDIDATES) {
      if (dismissed.has(cand.id)) continue;
      const fullPath = path.join(this.homeDir, ...cand.relParts);
      if (!(await isDir(fullPath))) continue;
      const canon = await canonicalPath(fullPath);
      if (configuredFolderCanons.has(canon)) continue;

      const skills = await scanSkillDir(fullPath);
      if (skills.length === 0) continue;

      detected.push({
        id: cand.id,
        name: cand.name,
        detail: tildePath(fullPath, this.homeDir),
        path: fullPath,
        skills,
      });
    }

    return {
      sources: [builtInEntry, ...configuredEntries],
      detected,
    };
  }
}
