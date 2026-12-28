import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';

import type {
  ImportItem,
  ImportResult,
} from '@n8n-werk/protocol/host-api/imports';

import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';
import {refreshRepoIdentities} from '../git/repo-identity';
import {
  findSetups,
  type FoundServer,
  type FoundSetup,
  liftSecrets,
  secretName,
} from '../import-sources';

/** What the other agents have, with what this host already has marked. */
function scan(ctx: AppContext): FoundSetup {
  return findSetups(ctx.env.homeDir, {
    servers: ctx.mcp.view().servers.map(s => s.name),
    folders: ctx.store.workspaces.flatMap(p =>
      p.sources.flatMap(s => (s.kind === 'folder' ? [s.path] : [])),
    ),
  });
}

/** Why an item failed, in words. File system errors would show codes and paths. */
function reason(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'EACCES' || code === 'EPERM')
    return "Boxy isn't allowed to read or copy one of its files";
  if (code === 'ENOENT') return 'one of its files is missing';
  if (code === 'ENOSPC') return 'the disk is full';
  if (code) return `something went wrong (${code})`;

  return err instanceof Error ? err.message : String(err);
}

/** Copies a skill whole or not at all: half of one would look installed, and never be offered again. */
function copySkill(dir: string, skillsDir: string, name: string): void {
  mkdirSync(skillsDir, {recursive: true});
  const to = path.join(skillsDir, name);
  // Beside its destination, so moving it there is one step. Dot-folders aren't read as skills.
  const staging = mkdtempSync(path.join(skillsDir, '.import-'));

  try {
    // A skill may be a link into a shared folder; the copy stands on its own.
    cpSync(dir, path.join(staging, 'skill'), {
      recursive: true,
      dereference: true,
    });

    if (existsSync(to))
      throw new Error('a skill of this name is there already');
    renameSync(path.join(staging, 'skill'), to);
  } finally {
    rmSync(staging, {recursive: true, force: true});
  }
}

/** Whether a server may use OAuth: one on the web that brought no credentials along. */
const maySignIn = ({config}: FoundServer) =>
  Boolean(config.url) &&
  !config.disabled &&
  !config.headers &&
  Object.keys(liftSecrets('', config).secrets).length === 0;

/**
 * Saves a server with its secrets kept apart from its config. A secret name already taken by a different value gets
 * the server's name in front. When secrets can't be saved here, the server is still added and asks for them.
 */
async function addServer(ctx: AppContext, server: FoundServer): Promise<void> {
  const lifted = liftSecrets(server.name, server.config);
  const saved = ctx.settings.mcpSecrets;
  let config = JSON.stringify(lifted.config);

  for (const [found, value] of Object.entries(lifted.secrets)) {
    let name = found;

    const taken = () =>
      saved.get(name) !== undefined && saved.get(name) !== value;

    if (taken()) {
      const own = secretName(`${server.name}_${found}`).slice(0, 96);
      name = own;
      for (let n = 2; taken(); n++) name = `${own}_${n}`;
      config = config.replaceAll(`\${${found}}`, `\${${name}}`);
    }

    try {
      if (saved.get(name) !== value) saved.set?.(name, value);
    } catch {
      // No safe place for secrets on this host: the placeholder stays, and the server shows what it is missing.
    }
  }

  if (!ctx.mcpService)
    throw new Error('MCP management is disabled for this host.');

  await ctx.mcpService.handle({
    type: 'mcp.save',
    name: server.name,
    config: JSON.parse(config),
  });
}

export function importHandlers(
  ctx: AppContext,
): Pick<Handlers, 'scanImports' | 'runImport'> {
  return {
    scanImports() {
      if (ctx.env.cloudOnly)
        return {apps: [], connections: [], projects: [], skills: []};
      const found = scan(ctx);

      for (const {app, problem} of found.problems)
        console.warn(`[import] couldn't read all of ${app}'s data: ${problem}`);

      const item = (
        id: string,
        name: string,
        from: ImportItem['from'],
        existing: boolean,
      ): ImportItem => ({id, name, from, ...(existing && {existing})});

      return {
        apps: found.apps,
        connections: found.servers.map(s =>
          item(s.name, s.name, s.from, s.existing),
        ),
        projects: found.projects.map(p => ({
          ...item(p.path, path.basename(p.path), p.from, p.existing),
          path: p.path,
          ...(p.lastActiveAt !== undefined && {lastActiveAt: p.lastActiveAt}),
        })),
        skills: found.skills.map(s => item(s.name, s.name, s.from, s.existing)),
      };
    },

    // Scans again rather than trusting the client with configs and paths: it only says which items it wants. What is
    // already here is never imported again, whatever the client asks for.
    async runImport(selection) {
      if (ctx.env.cloudOnly)
        throw new Error(
          'Importing from local apps is not available on a cloud host.',
        );
      const found = scan(ctx);
      const result: ImportResult = {
        connections: 0,
        projects: 0,
        skills: 0,
        signIns: 0,
        problems: [],
      };

      const wanted = (ids: readonly string[]) => new Set(ids);

      const servers = wanted(selection.connections);

      for (const server of found.servers.filter(
        s => !s.existing && servers.has(s.name),
      )) {
        try {
          await addServer(ctx, server);
          result.connections++;
          if (maySignIn(server)) result.signIns++;
        } catch (err) {
          result.problems.push({name: server.name, reason: reason(err)});
        }
      }

      // New servers' tools reach every session from its next message.
      if (result.connections > 0) ctx.threads.invalidateAll();

      const folders = wanted(selection.projects);

      for (const {path: folder} of found.projects.filter(
        p => !p.existing && folders.has(p.path),
      )) {
        try {
          const project = ctx.store.createWorkspace({
            name: path.basename(folder),
            sources: [{kind: 'folder', path: folder}],
          });

          void refreshRepoIdentities(ctx.store, project.id).catch(err =>
            console.error('Repo identity refresh failed:', err),
          );

          result.projects++;
        } catch (err) {
          result.problems.push({
            name: path.basename(folder),
            reason: reason(err),
          });
        }
      }

      if (result.projects > 0) ctx.broadcastWorkspace();

      const skills = wanted(selection.skills);
      const skillsDir = path.join(ctx.env.homeDir, '.agents', 'skills');

      for (const skill of found.skills.filter(
        s => !s.existing && skills.has(s.name),
      )) {
        try {
          copySkill(skill.dir, skillsDir, skill.name);
          result.skills++;
        } catch (err) {
          result.problems.push({name: skill.name, reason: reason(err)});
        }
      }

      return result;
    },
  };
}
