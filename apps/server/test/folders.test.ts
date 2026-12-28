import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, test} from 'node:test';

import {
  API_VERSION_HEADER,
  HOST_API_VERSION,
} from '@n8n-werk/protocol/host-api/wire';
import {localBoxes} from '@n8n-werk/sandbox';

import {type CloudServer, createCloudServer} from '../src/server';

let dir: string;
let folders: string;
let server: CloudServer;
let base: string;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'loop-folders-'));
  folders = join(dir, 'workspaces');
  mkdirSync(join(folders, 'notes'), {recursive: true});
  writeFileSync(join(folders, 'notes', 'hello.md'), '# hi\n');
  mkdirSync(join(dir, 'outside'));
  server = await createCloudServer(
    {
      dataDir: join(dir, 'data'),
      secretKey: randomBytes(32).toString('base64'),
      foldersRoot: folders,
    },
    {cloudProvider: localBoxes(join(dir, 'boxes')), loadCatalog: false},
  );

  await new Promise<void>(resolve =>
    server.http.listen(0, '127.0.0.1', resolve),
  );

  base = `http://127.0.0.1:${(server.http.address() as AddressInfo).port}`;
});

after(async () => {
  await server.close();
  rmSync(dir, {recursive: true, force: true});
});

const post = (path: string, body: unknown, token?: string) =>
  fetch(base + path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [API_VERSION_HEADER]: String(HOST_API_VERSION),
      ...(token ? {authorization: `Bearer ${token}`} : {}),
    },
    body: JSON.stringify(body),
  });

async function pair(): Promise<string> {
  assert.ok(server.devices);
  const {code} = server.devices.newPairingCode();
  const res = await post('/api/pair', {code, name: 'Phone'});

  return ((await res.json()) as {token: string}).token;
}

const call = async (token: string, name: string, args: unknown[] = []) =>
  (await (await post('/api/call', {name, args}, token)).json()) as {
    ok: boolean;
    value?: unknown;
    error?: string;
  };

test('capabilities name the folder root', async () => {
  const caps = (await (await fetch(`${base}/api/capabilities`)).json()) as {
    local: boolean;
    serverFolders?: string;
  };

  assert.equal(caps.local, false);
  assert.equal(caps.serverFolders, folders);
});

test('workspaces can be folders under the root, as in the desktop app', async () => {
  const token = await pair();

  const outside = await call(token, 'createWorkspace', [
    {name: 'Out', sources: [{kind: 'folder', path: join(dir, 'outside')}]},
  ]);

  assert.equal(outside.ok, false);
  assert.match(outside.error ?? '', /must be inside/);

  const escape = await call(token, 'createWorkspace', [
    {
      name: 'Esc',
      sources: [{kind: 'folder', path: join(folders, '..', 'outside')}],
    },
  ]);

  assert.equal(escape.ok, false);

  // A new name makes the folder, as the Mac's folder dialog would.
  const fresh = await call(token, 'createWorkspace', [
    {name: 'Fresh', sources: [{kind: 'folder', path: join(folders, 'fresh')}]},
  ]);

  assert.equal(fresh.ok, true, fresh.error);
  assert.ok(existsSync(join(folders, 'fresh')));

  const made = await call(token, 'createWorkspace', [
    {name: 'Notes', sources: [{kind: 'folder', path: join(folders, 'notes')}]},
  ]);

  assert.equal(made.ok, true, made.error);

  const ws = (await call(token, 'getAppState')).value as {
    local: boolean;
    placements: string[];
    activePlacement: string;
    workspaces: {
      name: string;
      sources: {path?: string; problem: string | null}[];
    }[];
  };

  assert.equal(ws.local, true);
  assert.deepEqual(ws.placements, ['local']);
  assert.equal(ws.activePlacement, 'local');
  const notes = ws.workspaces.find(p => p.name === 'Notes');
  assert.ok(notes);
  assert.equal(notes.sources[0]?.problem, null);

  const list = await call(token, 'listDir', ['notes']);
  assert.equal(list.ok, true, list.error);
  assert.match(JSON.stringify(list.value), /hello\.md/);
});

test('a repository workspace still runs its threads in the cloud checkout', async () => {
  const token = await pair();
  await call(token, 'updateSettings', [
    {gitToken: 'ghp_test', featureFlags: {projects: true}},
  ]);

  const made = await call(token, 'createWorkspace', [
    {name: 'Repo', sources: [{kind: 'repo', url: 'https://github.com/o/r'}]},
  ]);

  assert.equal(made.ok, true, made.error);

  const ws = (await call(token, 'getAppState')).value as {
    placements: string[];
    activePlacement: string;
    workspaces: {id: string; name: string}[];
  };

  assert.deepEqual(ws.placements, ['local', 'cloud']);
  assert.equal(ws.activePlacement, 'cloud');

  // Review threads and new named groups in a repo-only workspace also default to cloud placement.
  const repoProject = ws.workspaces.find(p => p.name === 'Repo');
  assert.ok(repoProject);
  const reviewId = await call(token, 'createReviewThread', [
    repoProject.id,
    null,
    'Review',
  ]);

  assert.equal(reviewId.ok, true, reviewId.error);

  const groupRes = await call(token, 'saveWorkspaceGroup', [
    repoProject.id,
    {
      id: 'grp-1',
      name: 'Feature',
      description: '',
      worktreeIds: [],
      issueIds: [],
      linearProjectIds: [],
      notes: '',
    },
    'create',
  ]);

  assert.equal(groupRes.ok, true, groupRes.error);

  const wsAfter = (await call(token, 'getAppState')).value as {
    threads: {
      id: string;
      workspaceId: string;
      placement?: string;
      workspaceGroupId?: string;
    }[];
  };

  const threads = wsAfter.threads.filter(t => t.workspaceId === repoProject.id);
  const reviewThread = threads.find(t => t.id === reviewId.value);
  assert.equal(reviewThread?.placement, 'cloud');
  const groupThread = threads.find(t => t.workspaceGroupId === 'grp-1');
  assert.equal(groupThread?.placement, 'cloud');
});

test('createPersonalProject is refused on a server with a folder root', async () => {
  const token = await pair();
  const res = await call(token, 'createPersonalWorkspace');

  assert.equal(res.ok, false);
  assert.match(res.error ?? '', /inside/);
  assert.equal(existsSync(join(dir, 'data', 'Boxy', 'Personal')), false);
});
