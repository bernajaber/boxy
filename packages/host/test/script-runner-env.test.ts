import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import type {Place} from '@n8n-werk/protocol/host-api/inputs';

import type {AppContext} from '../src/app-context.ts';
import {HostEvents} from '../src/events.ts';
import {scriptsHandlers} from '../src/handlers/scripts-handlers.ts';
import {ScriptRunner} from '../src/scripts/script-runner.ts';
import {WorkspaceStore} from '../src/stores/workspace-store.ts';

async function waitForFile(path: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();

  while (!existsSync(path)) {
    if (Date.now() - start > timeoutMs) throw new Error(`no ${path}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

test(
  'a workspace script keeps the user environment but never Boxy database URLs',
  {skip: process.platform === 'win32' && 'the script is a Unix shell command'},
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-scriptenv-'));
    const workDir = mkdtempSync(join(tmpdir(), 'loop-scriptenv-cwd-'));
    const out = join(workDir, 'env-dump.txt');
    const pgKey = 'N8N_WERK_LOCAL_PG_URL';
    const userKey = 'SCRIPTENV_USER_API_KEY';
    const pgSecret = 'postgres://postgres:TOPSECRET@127.0.0.1:5432/postgres';
    const userSecret = 'user-shell-secret';

    const priorPg = process.env[pgKey];
    const priorUser = process.env[userKey];
    const store = await WorkspaceStore.open(null, dir);
    const events = new HostEvents();
    const runner = new ScriptRunner(store, () => {});

    try {
      process.env[pgKey] = pgSecret;
      process.env[userKey] = userSecret;

      const project = store.createWorkspace({
        name: 'P',
        sources: [{kind: 'folder', path: workDir}],
      });

      const place: Place = {
        workspaceId: project.id,
        worktreeId: null,
        placement: 'local',
      };

      const ctx = {store, scripts: runner, events} as unknown as AppContext;
      const handlers = scriptsHandlers(ctx);
      const tmp = `${out}.tmp`;
      const script = await handlers.createScript(project.id, {
        name: 'Dump',
        // Write then rename, so the file only appears once complete (no read-before-write race).
        command: `env > ${JSON.stringify(tmp)} && mv ${JSON.stringify(tmp)} ${JSON.stringify(out)}`,
      });

      await handlers.runScript(place, {id: script.id, kind: 'script'});
      await waitForFile(out);

      const seen = readFileSync(out, 'utf8');
      assert.equal(
        seen.includes(pgSecret),
        false,
        "Boxy's database URL must not reach a workspace script",
      );

      // The user's own environment (here their API key) is left intact.
      assert.match(seen, new RegExp(`^${userKey}=${userSecret}$`, 'm'));
    } finally {
      if (priorPg === undefined) delete process.env[pgKey];
      else process.env[pgKey] = priorPg;
      if (priorUser === undefined) delete process.env[userKey];
      else process.env[userKey] = priorUser;
      rmSync(dir, {recursive: true, force: true});
      rmSync(workDir, {recursive: true, force: true});
    }
  },
);
