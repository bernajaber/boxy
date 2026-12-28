import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {after, test} from 'node:test';
import {pathToFileURL} from 'node:url';

import {findSetups, forEachApp, liftSecrets} from '../src/import-sources.ts';
import {connectInMemory, createHost} from '../src/index.ts';
import {parseJsonc} from '../src/jsonc.ts';
import {testEnv} from './host-env.ts';

const dirs: string[] = [];
after(() => dirs.forEach(d => rmSync(d, {recursive: true, force: true})));

const SKILL = '---\nname: demo\ndescription: Does a demo.\n---\nSteps.\n';

/** A home folder with all four agents set up, as their real files look. */
function fakeHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'loop-import-')));
  dirs.push(home);

  const write = (file: string, content: unknown) => {
    const full = join(home, file);
    mkdirSync(dirname(full), {recursive: true});
    writeFileSync(
      full,
      typeof content === 'string' ? content : JSON.stringify(content),
    );
  };

  const folder = (...parts: string[]) => {
    const dir = join(home, ...parts);
    mkdirSync(dir, {recursive: true});

    return dir;
  };

  const app = folder('Projects', 'app');
  const api = folder('Projects', 'api');
  const worktree = folder('.cursor', 'worktrees', 'app', 'x1');
  const dependency = folder('Projects', 'app', 'node_modules', 'left-pad');

  write('.claude.json', {
    mcpServers: {
      shared: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'shared-mcp'],
        env: {SHARED_API_KEY: 'claude-secret-value', LOG_LEVEL: 'debug'},
        disabled: true,
      },
    },
    projects: {[app]: {}, [join(home, 'Projects', 'gone')]: {}},
  });

  write('.claude/skills/demo/SKILL.md', SKILL);
  write('.claude/skills/broken/SKILL.md', 'No frontmatter here.');

  write(
    '.codex/config.toml',
    [
      '[mcp_servers.shared]',
      'command = "npx"',
      'args = ["-y", "shared-mcp"]',
      '',
      '[mcp_servers.remote]',
      'url = "http://127.0.0.1:9/mcp"',
      'bearer_token_env_var = "REMOTE_TOKEN"',
      'enabled = false',
      '',
      `[projects.${JSON.stringify(app)}]`,
      'trust_level = "trusted"',
      `[projects.${JSON.stringify(api)}]`,
      'trust_level = "trusted"',
    ].join('\n'),
  );

  write('.cursor/mcp.json', {
    mcpServers: {
      'My Tracer!': {
        url: 'http://127.0.0.1:9/tracer',
        headers: {Authorization: 'Bearer tracer-secret-value', 'X-Team': 'a'},
      },
      already: {url: 'http://127.0.0.1:9/already'},
      nothing: {note: 'neither a command nor a url'},
    },
  });

  write('.cursor/skills/demo/SKILL.md', SKILL);
  write('.cursor/skills/kept/SKILL.md', SKILL);
  write('.agents/skills/kept/SKILL.md', SKILL);

  const storage = 'Library/Application Support/Cursor/User/workspaceStorage';

  [app, api, worktree, dependency, home, join(home, 'Projects')].forEach(
    (dir, i) =>
      write(`${storage}/w${i}/workspace.json`, {
        folder: pathToFileURL(dir).href,
      }),
  );

  write(`${storage}/remote/workspace.json`, {
    folder: 'vscode-remote://ssh-remote/workspace',
  });

  write(
    '.config/opencode/opencode.jsonc',
    `{
      // opencode's own shape
      "mcp": {
        "local-one": {
          "type": "local",
          "command": ["bun", "x", "local-one"],
          "environment": {"ONE_TOKEN": "{env:ONE_TOKEN}"},
          "enabled": false,
        },
      },
    }`,
  );

  return home;
}

test('parseJsonc reads comments and trailing commas, and leaves strings alone', () => {
  assert.deepEqual(
    parseJsonc('{"a": "x // not a comment", /* b */ "c": [1, 2,], }'),
    {a: 'x // not a comment', c: [1, 2]},
  );

  // A comment between the last comma and its bracket, and a string that looks like one.
  assert.deepEqual(parseJsonc('{"a": ",]", // last\n /* one */ }'), {a: ',]'});
  // What's left out keeps its place, so an error is where the file has it.
  assert.throws(() => parseJsonc('{/* b */ "a" 1}'), /position 13/);
});

test('liftSecrets replaces secrets with placeholders and keeps plain values', () => {
  const lifted = liftSecrets('my-tracer', {
    url: 'https://example.com/mcp',
    headers: {Authorization: 'Bearer abc123', 'X-Team': 'platform'},
    env: {API_KEY: 'k-1', LOG_LEVEL: 'debug', OTHER_TOKEN: '${OTHER_TOKEN}'},
  });

  assert.deepEqual(lifted.config.headers, {
    Authorization: 'Bearer ${MY_TRACER_TOKEN}',
    'X-Team': 'platform',
  });

  assert.deepEqual(lifted.config.env, {
    API_KEY: '${API_KEY}',
    LOG_LEVEL: 'debug',
    OTHER_TOKEN: '${OTHER_TOKEN}',
  });

  assert.deepEqual(lifted.secrets, {MY_TRACER_TOKEN: 'abc123', API_KEY: 'k-1'});
});

test('liftSecrets takes secrets out of arguments and URLs, and running it gets the same values back', () => {
  const token = `ghp_${'a1B2'.repeat(9)}`;
  const args = [
    '-y',
    'some-mcp',
    '--api-key',
    'arg-secret',
    '--token=eq-secret',
    '-e',
    'SERVICE_PASSWORD=env-secret',
    '--header',
    'Authorization: Bearer head-secret',
    'postgresql://me:db-secret@localhost:5432/app',
    'https://example.com/mcp?access_token=query-secret&team=a',
    token,
  ];

  const plain = [
    '--author',
    'me',
    '--max-token',
    '4096',
    '--token',
    '${ALREADY}',
    '--api-key',
    '--verbose',
    'https://example.com/mcp?team=a',
    '@scope/pkg@1.2.3',
    'key-value-store',
  ];

  const {config, secrets} = liftSecrets('my-db', {
    command: 'npx',
    args: [...args, ...plain],
  });

  const saved = JSON.stringify(config);
  assert.doesNotMatch(saved, /-secret|ghp_/);
  assert.match(saved, /team=a/);
  assert.deepEqual(config.args?.slice(args.length), plain);

  const fill = (text: string) =>
    text.replace(/\$\{(\w+)\}/g, (all, name: string) => secrets[name] ?? all);

  assert.deepEqual(config.args?.map(fill), [...args, ...plain]);

  const remote = liftSecrets('remote', {
    url: 'https://example.com/mcp?apiKey=a%2Fb&team=a',
  });

  assert.equal(
    remote.config.url,
    'https://example.com/mcp?apiKey=${REMOTE_APIKEY}&team=a',
  );

  assert.deepEqual(remote.secrets, {REMOTE_APIKEY: 'a%2Fb'});
});

test('different servers of one name are all listed, and the same one only once', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'loop-import-names-')));
  dirs.push(home);

  const write = (file: string, content: string) => {
    const full = join(home, file);
    mkdirSync(dirname(full), {recursive: true});
    writeFileSync(full, content);
  };

  const servers = (mcpServers: unknown) => JSON.stringify({mcpServers});
  const url = (path: string) => ({url: `http://127.0.0.1:9/${path}`});

  write(
    '.claude.json',
    servers({
      tracker: url('one'),
      'My Server!': url('a'),
      'my-server': url('b'),
      データ: url('jp'),
      account: {...url('acc'), headers: {Authorization: 'Bearer work'}},
      bridged: {command: 'npx', args: ['-y', 'mcp-remote', url('br').url]},
    }),
  );

  write(
    '.codex/config.toml',
    '[mcp_servers.tracker]\nurl = "http://127.0.0.1:9/two"\n',
  );

  // A comment and a trailing comma, a byte order mark, and Codex's `tracker` again.
  write(
    '.cursor/mcp.json',
    `\uFEFF{ // mine
      "mcpServers": {
        "tracker": {"url": "http://127.0.0.1:9/two/"},
        "account": {"url": "http://127.0.0.1:9/acc", "headers": {"Authorization": "Bearer home"}},
        "bridged": {"url": "http://127.0.0.1:9/br"},
      },
    }`,
  );

  // Two of VS Code's own files.
  write('.vscode/mcp.json', JSON.stringify({servers: {tool: url('x')}}));
  write(
    'Library/Application Support/Code/User/mcp.json',
    JSON.stringify({servers: {tool: url('y')}}),
  );

  const scan = (have: string[]) =>
    findSetups(home, {servers: have, folders: []}, 'darwin');

  const found = scan([]);

  assert.deepEqual(found.problems, []);
  assert.deepEqual(
    found.servers.map(s => [s.name, s.from, s.config.url ?? 'npx']),
    [
      ['account', ['claude-code'], url('acc').url],
      ['account-cursor', ['cursor'], url('acc').url],
      ['bridged', ['claude-code', 'cursor'], 'npx'],
      ['connection', ['claude-code'], url('jp').url],
      ['My-Server', ['claude-code'], url('a').url],
      ['my-server-2', ['claude-code'], url('b').url],
      ['tool', ['vscode'], url('y').url],
      ['tool-2', ['vscode'], url('x').url],
      ['tracker', ['claude-code'], url('one').url],
      ['tracker-codex', ['codex', 'cursor'], url('two').url],
    ],
  );

  // Names stay the same from scan to scan, so what was imported is recognised.
  assert.deepEqual(
    scan(['tracker', 'My-Server'])
      .servers.filter(s => s.existing)
      .map(s => s.name),
    ['My-Server', 'tracker'],
  );
});

test('a skill that fails to copy leaves nothing behind and can be imported again', async t => {
  if (process.platform === 'win32' || process.getuid?.() === 0)
    return t.skip('needs file permissions');

  const home = fakeHome();
  const locked = join(home, '.claude', 'skills', 'demo', 'data.txt');
  writeFileSync(locked, 'x');
  chmodSync(locked, 0o000);

  const host = await createHost({
    env: {...testEnv(join(home, 'data')), homeDir: home},
    loadCatalog: false,
  });

  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
  );

  const only = {connections: [], projects: [], skills: ['demo']};

  try {
    const failed = await client.invoke('runImport', only);
    assert.equal(failed.skills, 0);
    assert.deepEqual(failed.problems, [
      {
        name: 'demo',
        reason: "Boxy isn't allowed to read or copy one of its files",
      },
    ]);

    assert.deepEqual(readdirSync(join(home, '.agents', 'skills')), ['kept']);

    chmodSync(locked, 0o644);
    assert.equal((await client.invoke('runImport', only)).skills, 1);
    assert.deepEqual(readdirSync(join(home, '.agents', 'skills')).sort(), [
      'demo',
      'kept',
    ]);

    assert.ok(existsSync(join(home, '.agents', 'skills', 'demo', 'data.txt')));
  } finally {
    client.close();
    await host.dispose(100);
  }
});

test('an imported secret never replaces a different one saved under its name', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'loop-import-keys-')));
  dirs.push(home);
  const env = (API_KEY: string) => ({command: 'true', env: {API_KEY}});
  writeFileSync(
    join(home, '.claude.json'),
    JSON.stringify({mcpServers: {one: env('new-1'), two: env('new-2')}}),
  );

  const host = await createHost({
    env: {...testEnv(join(home, 'data')), homeDir: home},
    loadCatalog: false,
  });

  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
  );

  try {
    const secrets = host.context.settings.mcpSecrets;
    secrets.set?.('API_KEY', 'mine');
    secrets.set?.('ONE_API_KEY', 'also mine');
    await client.invoke('runImport', {
      connections: ['one', 'two'],
      projects: [],
      skills: [],
    });

    assert.deepEqual(
      ['API_KEY', 'ONE_API_KEY', 'ONE_API_KEY_2', 'TWO_API_KEY'].map(n =>
        secrets.get(n),
      ),
      ['mine', 'also mine', 'new-1', 'new-2'],
    );
  } finally {
    client.close();
    await host.dispose(100);
  }
});

test('findSetups lists what each agent has, once, without what is not a project', () => {
  const home = fakeHome();
  const found = findSetups(home, {servers: ['Already'], folders: []}, 'darwin');

  assert.deepEqual(
    found.apps.map(a => a.id),
    ['claude-code', 'codex', 'cursor', 'opencode'],
  );

  // One entry per name, from the first agent that has it; names n8n Werk can't use are rewritten. A server n8n Werk
  // has under the same name, whatever its case, is listed as existing.
  assert.deepEqual(
    found.servers.map(s => [s.name, s.from, s.existing]),
    [
      ['already', ['cursor'], true],
      ['local-one', ['opencode'], false],
      ['My-Tracer', ['cursor'], false],
      ['remote', ['codex'], false],
      ['shared', ['claude-code', 'codex'], false],
    ],
  );

  const server = (name: string) =>
    found.servers.find(s => s.name === name)!.config;

  assert.deepEqual(server('shared'), {
    command: 'npx',
    args: ['-y', 'shared-mcp'],
    env: {SHARED_API_KEY: 'claude-secret-value', LOG_LEVEL: 'debug'},
    disabled: true,
  });

  assert.deepEqual(server('remote'), {
    url: 'http://127.0.0.1:9/mcp',
    headers: {Authorization: 'Bearer ${REMOTE_TOKEN}'},
    disabled: true,
  });

  assert.deepEqual(server('local-one'), {
    command: 'bun',
    args: ['x', 'local-one'],
    env: {ONE_TOKEN: '${ONE_TOKEN}'},
    disabled: true,
  });

  // Not the worktree, the dependency, the home folder, the folder holding the others, or the one that is gone.
  assert.deepEqual(
    found.projects.map(p => [p.path, p.from]),
    [
      [join(home, 'Projects', 'app'), ['claude-code', 'codex', 'cursor']],
      [join(home, 'Projects', 'api'), ['codex', 'cursor']],
    ],
  );

  // `kept` is already in ~/.agents/skills; `broken` isn't a skill.
  assert.deepEqual(
    found.skills.map(s => [s.name, s.from, s.existing]),
    [
      ['demo', ['claude-code', 'cursor'], false],
      ['kept', ['cursor'], true],
    ],
  );

  const api = join(home, 'Projects', 'api');
  assert.deepEqual(
    findSetups(home, {servers: [], folders: [api]}, 'darwin').projects.map(
      p => [p.path, p.existing],
    ),
    [
      [join(home, 'Projects', 'app'), false],
      [api, true],
    ],
  );
});

test('findSetups finds nothing in a home folder without the agents', () => {
  const home = mkdtempSync(join(tmpdir(), 'loop-import-empty-'));
  dirs.push(home);

  assert.deepEqual(findSetups(home), {
    apps: [],
    problems: [],
    servers: [],
    projects: [],
    skills: [],
  });
});

test('findSetups reads opencode projects from SQLite databases and legacy storage', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'loop-import-oc-')));
  dirs.push(home);

  const folder = (...parts: string[]) => {
    const dir = join(home, ...parts);
    mkdirSync(dir, {recursive: true});

    return dir;
  };

  const active = folder('Projects', 'active');
  const archived = folder('Projects', 'archived');
  const beta = folder('Projects', 'beta');
  const legacy = folder('Projects', 'legacy');
  const configDir = folder('.config', 'opencode');
  const dataDir = folder('.local', 'share', 'opencode');

  // Primary SQLite database with `time_archived`.
  const db = new DatabaseSync(join(dataDir, 'opencode.db'));
  db.exec(
    'CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL, time_archived INTEGER)',
  );

  const insert = db.prepare(
    'INSERT INTO project (id, worktree, time_archived) VALUES (?, ?, ?)',
  );

  insert.run('p1', active, null);
  insert.run('p2', archived, 1700000000);
  insert.run('p3', home, null);
  insert.run('p4', configDir, null);
  insert.run('p5', join(home, 'Projects', 'missing'), null);
  db.close();

  // Channel database with an older schema (no `time_archived` column).
  const betaDb = new DatabaseSync(join(dataDir, 'opencode-beta.db'));
  betaDb.exec(
    'CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL)',
  );

  betaDb
    .prepare('INSERT INTO project (id, worktree) VALUES (?, ?)')
    .run('b1', beta);

  betaDb.close();

  // Corrupt database is skipped without breaking the scan.
  writeFileSync(join(dataDir, 'opencode-broken.db'), 'not a sqlite file');

  // Legacy JSON storage from older opencode versions.
  const legacyDir = folder('.local', 'share', 'opencode', 'storage', 'project');
  writeFileSync(
    join(legacyDir, 'legacy.json'),
    JSON.stringify({id: 'l1', worktree: legacy}),
  );

  writeFileSync(
    join(legacyDir, 'global.json'),
    JSON.stringify({id: 'global', worktree: '/'}),
  );

  const found = findSetups(home);

  assert.deepEqual(
    found.apps.map(a => a.id),
    ['opencode'],
  );

  assert.deepEqual(
    found.projects.map(p => [p.path, p.from]),
    [
      [active, ['opencode']],
      [beta, ['opencode']],
      [legacy, ['opencode']],
    ],
  );
});

test('runImport brings over the chosen items, and a second scan lists them as existing and leaves them alone', async () => {
  const home = fakeHome();
  const loopHome = join(home, '.n8n-loop');
  const before = process.env.N8N_LOOP_HOME;
  process.env.N8N_LOOP_HOME = loopHome;

  const host = await createHost({
    env: {...testEnv(join(home, 'data')), homeDir: home},
    loadCatalog: false,
  });

  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
  );

  try {
    const scan = await client.invoke('scanImports');
    assert.deepEqual(
      scan.connections.map(c => c.id),
      ['already', 'local-one', 'My-Tracer', 'remote', 'shared'],
    );

    // Secrets never reach the client.
    assert.doesNotMatch(JSON.stringify(scan), /secret-value/);

    const app = join(home, 'Projects', 'app');
    const result = await client.invoke('runImport', {
      connections: ['My-Tracer', 'shared', 'not-in-the-scan'],
      projects: [app],
      skills: ['demo'],
    });

    assert.deepEqual(result, {
      connections: 2,
      projects: 1,
      skills: 1,
      signIns: 0,
      problems: [],
    });

    const savedText =
      await host.context.storage.documents.read('mcp/servers.json');

    assert.ok(
      savedText,
      'imported MCP servers should be saved in storage.documents',
    );

    const saved = JSON.parse(savedText);
    assert.equal(existsSync(join(loopHome, 'mcp.json')), false);
    assert.deepEqual(saved.mcpServers['My-Tracer'], {
      url: 'http://127.0.0.1:9/tracer',
      headers: {Authorization: 'Bearer ${MY_TRACER_TOKEN}', 'X-Team': 'a'},
    });

    assert.equal(
      saved.mcpServers.shared.env.SHARED_API_KEY,
      '${SHARED_API_KEY}',
    );

    assert.doesNotMatch(JSON.stringify(saved), /secret-value/);

    const secrets = host.context.settings.mcpSecrets;
    assert.equal(secrets.get('MY_TRACER_TOKEN'), 'tracer-secret-value');
    assert.equal(secrets.get('SHARED_API_KEY'), 'claude-secret-value');

    const workspace = await client.invoke('getAppState');
    const project = workspace.workspaces.find(p => p.name === 'app');
    assert.equal(project?.sources[0]?.kind, 'folder');
    // An imported project gets an icon of its own rather than the default.
    assert.ok(project?.icon && project.icon.glyph !== 'stack');

    // Setup makes the Personal project after the import; it still comes first.
    await client.invoke('createPersonalWorkspace');
    assert.deepEqual(
      (await client.invoke('getAppState')).workspaces.map(p => p.name),
      ['Personal', 'app'],
    );

    assert.ok(existsSync(join(home, '.agents', 'skills', 'demo', 'SKILL.md')));

    const again = await client.invoke('scanImports');
    const existing = (items: typeof again.connections) =>
      items.filter(i => i.existing).map(i => i.name);

    assert.equal(again.connections.length, 5);
    assert.deepEqual(existing(again.connections), ['My-Tracer', 'shared']);
    assert.deepEqual(existing(again.projects), ['app']);
    assert.equal(again.projects.length, 2);
    assert.deepEqual(existing(again.skills), ['demo', 'kept']);

    // Asking for what is already here does nothing, and isn't a problem.
    assert.deepEqual(
      await client.invoke('runImport', {
        connections: ['My-Tracer', 'shared'],
        projects: [app],
        skills: ['demo', 'kept'],
      }),
      {connections: 0, projects: 0, skills: 0, signIns: 0, problems: []},
    );
  } finally {
    client.close();
    await host.dispose(100);
    if (before === undefined) delete process.env.N8N_LOOP_HOME;
    else process.env.N8N_LOOP_HOME = before;
  }
});

test('findSetups collapses linked worktrees and repo subdirectories into their main repo root', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'loop-import-git-')));
  dirs.push(home);

  const mkdir = (...parts: string[]) => {
    const dir = join(home, ...parts);
    mkdirSync(dir, {recursive: true});

    return dir;
  };

  // Main repo A with two linked worktrees (one in a visible Orca-like folder, one in a dot-folder).
  const repoA = mkdir('Projects', 'repo-a');
  const repoAGit = mkdir('Projects', 'repo-a', '.git');
  const wt1Git = mkdir('Projects', 'repo-a', '.git', 'worktrees', 'feat-1');
  const wt2Git = mkdir('Projects', 'repo-a', '.git', 'worktrees', 'feat-2');
  writeFileSync(join(wt1Git, 'commondir'), '../..\n');
  writeFileSync(join(wt2Git, 'commondir'), '../..\n');

  const orcaWt1 = mkdir('Orca', 'worktrees', 'repo-a-feat-1');
  writeFileSync(join(orcaWt1, '.git'), `gitdir: ${wt1Git}\n`);
  const dotWt2 = mkdir('.claude', 'worktrees', 'repo-a-feat-2');
  writeFileSync(join(dotWt2, '.git'), `gitdir: ${wt2Git}\n`);

  // Main repo B: user only ever opened its worktree, never the main checkout directly.
  const repoB = mkdir('Projects', 'repo-b');
  mkdir('Projects', 'repo-b', '.git');
  const wtBGit = mkdir('Projects', 'repo-b', '.git', 'worktrees', 'bugfix');
  writeFileSync(join(wtBGit, 'commondir'), '../..\n');
  const orcaWtB = mkdir('Orca', 'worktrees', 'repo-b-bugfix');
  writeFileSync(join(orcaWtB, '.git'), `gitdir: ${wtBGit}\n`);

  // Monorepo C with subdirectories and a submodule (no commondir).
  const repoC = mkdir('Projects', 'monorepo');
  mkdir('Projects', 'monorepo', '.git');
  const pkgWeb = mkdir('Projects', 'monorepo', 'packages', 'web');
  const pkgApi = mkdir('Projects', 'monorepo', 'packages', 'api');
  const submodGit = mkdir('Projects', 'monorepo', '.git', 'modules', 'vendor');
  const submod = mkdir('Projects', 'monorepo', 'vendor');
  writeFileSync(join(submod, '.git'), `gitdir: ${submodGit}\n`);

  // Make repoA's main checkout look old, but its worktree index fresh.
  const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
  writeFileSync(join(repoAGit, 'index'), 'old');
  utimesSync(join(repoAGit, 'index'), sixtyDaysAgo, sixtyDaysAgo);
  utimesSync(repoA, sixtyDaysAgo, sixtyDaysAgo);
  writeFileSync(join(wt1Git, 'index'), 'fresh');

  // Stale repo D (90 days old) opened in two apps should still rank behind recent repos.
  const repoD = mkdir('Projects', 'stale-repo');
  const repoDGit = mkdir('Projects', 'stale-repo', '.git');
  const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  writeFileSync(join(repoDGit, 'index'), 'ancient');
  utimesSync(join(repoDGit, 'index'), ninetyDaysAgo, ninetyDaysAgo);
  utimesSync(repoD, ninetyDaysAgo, ninetyDaysAgo);

  writeFileSync(
    join(home, '.claude.json'),
    JSON.stringify({
      projects: {
        [orcaWt1]: {},
        [dotWt2]: {},
        [orcaWtB]: {},
        [pkgWeb]: {},
        [pkgApi]: {},
        [submod]: {},
        [repoD]: {},
      },
    }),
  );

  mkdir('.codex');
  writeFileSync(
    join(home, '.codex', 'config.toml'),
    [
      `[projects.${JSON.stringify(repoA)}]`,
      'trust_level = "trusted"',
      `[projects.${JSON.stringify(repoD)}]`,
      'trust_level = "trusted"',
    ].join('\n'),
  );

  const found = findSetups(home, {servers: [], folders: []}, 'darwin');

  assert.deepEqual(
    found.projects.map(p => [p.path, p.from]),
    [
      // repoA is recent (boosted by wt1's fresh index) and present in 2 apps.
      [repoA, ['claude-code', 'codex']],
      // monorepo (collapsed from packages/web & packages/api) is NOT dropped despite submodule inside it.
      [repoC, ['claude-code']],
      // repoB recovered from its Orca worktree.
      [repoB, ['claude-code']],
      // submodule stays its own repo rather than merging into monorepo or dropping monorepo.
      [submod, ['claude-code']],
      // stale-repo is >30d old so it sorts after all recent repos despite being in 2 apps.
      [repoD, ['claude-code', 'codex']],
    ],
  );

  // Previously imported worktrees or subfolders mark their main repo as existing.
  const withExisting = findSetups(
    home,
    {servers: [], folders: [orcaWt1, pkgWeb]},
    'darwin',
  );

  assert.deepEqual(
    withExisting.projects.filter(p => p.existing).map(p => p.path),
    [repoA, repoC],
  );
});

test('findSetups reads VS Code, Claude Desktop, Windsurf, Kiro, and Gemini CLI', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'loop-import-ades-')));
  dirs.push(home);

  const write = (file: string, content: string) => {
    const full = join(home, file);
    mkdirSync(dirname(full), {recursive: true});
    writeFileSync(full, content);
  };

  const folder = (...parts: string[]) => {
    const dir = join(home, ...parts);
    mkdirSync(dir, {recursive: true});

    return dir;
  };

  const vsRepo = folder('code', 'vs-app');
  const windsurfRepo = folder('code', 'ws-app');
  const kiroRepo = folder('code', 'kiro-app');

  // Claude Desktop: standard mcpServers JSON.
  write(
    'Library/Application Support/Claude/claude_desktop_config.json',
    JSON.stringify({
      mcpServers: {
        filesystem: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem'],
        },
      },
    }),
  );

  // VS Code: User/mcp.json (servers key, JSONC) + Cline + Roo Code + workspaceStorage.
  write(
    'Library/Application Support/Code/User/mcp.json',
    `{
      // VS Code user MCP config
      "servers": {
        "github": {"type": "http", "url": "https://api.githubcopilot.com/mcp/"}
      }
    }`,
  );

  write(
    'Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json',
    JSON.stringify({
      mcpServers: {
        clineTool: {command: 'npx', args: ['cline-mcp']},
      },
    }),
  );

  write(
    'Library/Application Support/Code/User/globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json',
    JSON.stringify({
      mcpServers: {
        rooTool: {command: 'npx', args: ['roo-mcp']},
      },
    }),
  );

  write(
    'Library/Application Support/Code/User/workspaceStorage/hash1/workspace.json',
    JSON.stringify({folder: pathToFileURL(vsRepo).href}),
  );

  // Windsurf: mcp_config.json with serverUrl + workspaceStorage + skills.
  write(
    '.codeium/windsurf/mcp_config.json',
    JSON.stringify({
      mcpServers: {
        linear: {serverUrl: 'https://mcp.linear.app/mcp'},
      },
    }),
  );

  write(
    'Library/Application Support/Windsurf/User/workspaceStorage/hash2/workspace.json',
    JSON.stringify({folder: pathToFileURL(windsurfRepo).href}),
  );

  write(
    '.codeium/windsurf/skills/windsurf-skill/SKILL.md',
    '---\nname: windsurf-skill\ndescription: A Windsurf skill\n---\nBody\n',
  );

  // Kiro: settings/mcp.json + workspaceStorage.
  write(
    '.kiro/settings/mcp.json',
    JSON.stringify({
      mcpServers: {
        awsDocs: {
          command: 'uvx',
          args: ['awslabs.aws-documentation-mcp-server'],
        },
      },
    }),
  );

  write(
    'Library/Application Support/Kiro/User/workspaceStorage/hash3/workspace.json',
    JSON.stringify({folder: pathToFileURL(kiroRepo).href}),
  );

  // Gemini CLI: settings.json with httpUrl + skills.
  write(
    '.gemini/settings.json',
    JSON.stringify({
      mcpServers: {
        geminiRemote: {httpUrl: 'https://mcp.example.com/http'},
      },
    }),
  );

  write(
    '.gemini/skills/gemini-skill/SKILL.md',
    '---\nname: gemini-skill\ndescription: A Gemini CLI skill\n---\nBody\n',
  );

  const found = findSetups(home, {servers: [], folders: []}, 'darwin');

  assert.deepEqual(
    found.apps.map(a => a.id),
    ['claude-desktop', 'vscode', 'windsurf', 'kiro', 'gemini-cli'],
  );

  assert.deepEqual(
    found.servers.map(s => [s.name, s.from, s.config.url ?? s.config.command]),
    [
      ['awsDocs', ['kiro'], 'uvx'],
      ['clineTool', ['vscode'], 'npx'],
      ['filesystem', ['claude-desktop'], 'npx'],
      ['geminiRemote', ['gemini-cli'], 'https://mcp.example.com/http'],
      ['github', ['vscode'], 'https://api.githubcopilot.com/mcp/'],
      ['linear', ['windsurf'], 'https://mcp.linear.app/mcp'],
      ['rooTool', ['vscode'], 'npx'],
    ],
  );

  assert.deepEqual(
    found.projects
      .map(p => [p.path, p.from])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    [
      [kiroRepo, ['kiro']],
      [vsRepo, ['vscode']],
      [windsurfRepo, ['windsurf']],
    ],
  );

  assert.deepEqual(
    found.skills.map(s => [s.name, s.from]),
    [
      ['gemini-skill', ['gemini-cli']],
      ['windsurf-skill', ['windsurf']],
    ],
  );
});

test('findSetups reads the local repos of every Orca profile', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'loop-import-orca-')));
  dirs.push(home);

  const folder = (...parts: string[]) => {
    const dir = join(home, ...parts);
    mkdirSync(dir, {recursive: true});

    return dir;
  };

  const profile = (name: string) =>
    join(
      folder('Library', 'Application Support', 'orca', 'profiles', name),
      'profile-state.db',
    );

  const save = (file: string, payload: string) => {
    const db = new DatabaseSync(file);

    db.exec(
      'CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL)',
    );

    db.prepare('INSERT INTO profile_state_documents VALUES (?, ?)').run(
      'repos',
      payload,
    );

    db.close();
  };

  const web = folder('code', 'web');
  const notes = folder('code', 'notes');
  const api = folder('code', 'api');
  const ssh = folder('code', 'ssh');
  const paired = folder('code', 'paired');
  const hidden = folder('code', 'hidden');

  save(
    profile('personal'),
    JSON.stringify([
      {path: web, kind: 'git', executionHostId: 'local'},
      {path: notes, kind: 'folder', connectionId: null},
      {path: ssh, kind: 'git', connectionId: 'ssh-1'},
      {path: paired, kind: 'git', executionHostId: 'runtime:abc'},
      {path: hidden, kind: 'git', hiddenAt: 1},
      {path: join(home, 'code', 'gone'), kind: 'git'},
      {kind: 'git'},
      null,
    ]),
  );

  save(profile('work'), JSON.stringify([{path: api}, {path: web}]));

  // Profiles that can't be read never break the scan or hide the others.
  save(profile('bad-json'), '{');
  save(profile('new-shape'), '{"repos": []}');
  writeFileSync(profile('corrupt'), 'not a database');
  new DatabaseSync(profile('no-table')).close();
  profile('empty');

  const locked = profile('locked');
  save(locked, JSON.stringify([{path: ssh}]));
  const lock = new DatabaseSync(locked);
  lock.exec('BEGIN EXCLUSIVE');

  try {
    const found = findSetups(home, {servers: [], folders: [api]}, 'darwin');

    assert.deepEqual(found.apps, [
      {id: 'orca', name: 'Orca', unreadable: 'data'},
    ]);

    assert.deepEqual(
      new Set(found.problems.map(p => p.problem)),
      new Set(['unreadable-database', 'changed-format']),
    );

    assert.deepEqual(
      found.projects
        .map(p => [p.path, p.from, p.existing])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      [
        [api, ['orca'], true],
        [notes, ['orca'], false],
        [web, ['orca'], false],
      ],
    );
  } finally {
    lock.close();
  }
});

test('an app whose data changed is marked unreadable, and the others still come through', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'loop-import-broken-')));
  dirs.push(home);

  const write = (file: string, content: string) => {
    const full = join(home, file);
    mkdirSync(dirname(full), {recursive: true});
    writeFileSync(full, content);
  };

  const app = join(home, 'code', 'app');
  mkdirSync(app, {recursive: true});

  write('.claude.json', JSON.stringify({projects: {[app]: {}}}));
  write('.codex/config.toml', 'token = "top-secret-value');
  write('.cursor/mcp.json', JSON.stringify({mcpServers: ['moved']}));
  // An empty file is an app that was never set up, not a broken one.
  write('.gemini/settings.json', '');
  // Orca without the database this reads.
  write('Library/Application Support/orca/profiles/personal/state-v2.db', '');

  const found = findSetups(home, {servers: [], folders: []}, 'darwin');

  assert.deepEqual(found.apps, [
    {id: 'claude-code', name: 'Claude Code'},
    {id: 'codex', name: 'Codex', unreadable: 'settings'},
    {id: 'cursor', name: 'Cursor', unreadable: 'data'},
    {id: 'gemini-cli', name: 'Gemini CLI'},
    {id: 'orca', name: 'Orca', unreadable: 'data'},
  ]);

  assert.deepEqual(
    found.projects.map(p => p.path),
    [app],
  );

  // Exactly these: no paths and nothing out of the files.
  assert.deepEqual(found.problems, [
    {app: 'codex', problem: 'invalid-config'},
    {app: 'cursor', problem: 'changed-format'},
    {app: 'orca', problem: 'changed-format'},
  ]);
});

test('findSetups reads active T3 Code workspaces from the highest-version state database', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'loop-import-t3-')));
  dirs.push(home);

  const folder = (...parts: string[]) => {
    const dir = join(home, ...parts);
    mkdirSync(dir, {recursive: true});

    return dir;
  };

  const userdata = folder('.t3', 'userdata');
  const active = folder('code', 'active-repo');
  const existing = folder('code', 'already-here');
  const deleted = folder('code', 'deleted-repo');
  const archived = folder('code', 'archived-repo');
  const v1Only = folder('code', 'removed-in-v2');

  // Frozen v1 snapshot kept beside statev2.sqlite after upgrading: must not resurrect removed projects.
  const v1 = new DatabaseSync(join(userdata, 'state.sqlite'));
  v1.exec(
    'CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, deleted_at TEXT)',
  );

  v1.prepare(
    'INSERT INTO projection_projects (project_id, workspace_root, deleted_at) VALUES (?, ?, ?)',
  ).run('p-v1', v1Only, null);

  v1.close();

  // Multi-folder T3 Code project: non-repo container with discovered git repos + an explicitly added external folder.
  const multiContainer = folder('code', 'multi-workspace');
  const nestedRepo = folder('code', 'multi-workspace', 'svc-a');
  mkdirSync(join(nestedRepo, '.git'));
  const addedFolder = folder('code', 'shared-lib');
  const malformedHost = folder('code', 'malformed-tracked');

  const v2 = new DatabaseSync(join(userdata, 'statev2.sqlite'));
  v2.exec(
    'CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, tracked_folders_json TEXT, deleted_at TEXT, archived_at TEXT)',
  );

  const insert = v2.prepare(
    'INSERT INTO projection_projects (project_id, workspace_root, tracked_folders_json, deleted_at, archived_at) VALUES (?, ?, ?, ?, ?)',
  );

  insert.run('p1', active, '[]', null, null);
  insert.run('p2', existing, '[]', null, null);
  insert.run('p3', deleted, '[]', '2026-11-01T00:00:00.000Z', null);
  insert.run('p4', archived, '[]', null, '2026-11-02T00:00:00.000Z');
  insert.run('p5', join(home, 'code', 'gone'), '[]', null, null);
  insert.run(
    'p6',
    multiContainer,
    JSON.stringify([
      {path: nestedRepo, name: 'svc-a', discovered: true},
      {path: addedFolder, name: 'shared-lib'},
      {path: join(home, 'code', 'missing-tracked'), name: 'missing'},
      null,
    ]),
    null,
    null,
  );

  insert.run('p7', malformedHost, '{not json', null, null);
  v2.close();

  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    const found = findSetups(
      home,
      {servers: [], folders: [existing]},
      platform,
    );

    assert.deepEqual(found.apps, [{id: 't3-code', name: 'T3 Code'}]);
    assert.deepEqual(found.problems, []);
    assert.deepEqual(
      found.projects
        .map(p => [p.path, p.from, p.existing])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      [
        [active, ['t3-code'], false],
        [existing, ['t3-code'], true],
        [malformedHost, ['t3-code'], false],
        [nestedRepo, ['t3-code'], false],
        [addedFolder, ['t3-code'], false],
      ],
    );
  }
});

test('findSetups reads older T3 Code v1 state.sqlite without archived_at and reports schema or db problems', () => {
  // v1-only install (no archived_at column yet).
  const v1Home = realpathSync(
    mkdtempSync(join(tmpdir(), 'loop-import-t3-v1-')),
  );

  dirs.push(v1Home);
  const v1Repo = join(v1Home, 'code', 'legacy');
  mkdirSync(v1Repo, {recursive: true});
  const v1Userdata = join(v1Home, '.t3', 'userdata');
  mkdirSync(v1Userdata, {recursive: true});
  const v1Db = new DatabaseSync(join(v1Userdata, 'state.sqlite'));
  v1Db.exec(
    'CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, deleted_at TEXT)',
  );

  v1Db
    .prepare(
      'INSERT INTO projection_projects (project_id, workspace_root, deleted_at) VALUES (?, ?, ?)',
    )
    .run('p1', v1Repo, null);

  v1Db.close();

  const v1Found = findSetups(v1Home, {servers: [], folders: []}, 'darwin');
  assert.deepEqual(v1Found.apps, [{id: 't3-code', name: 'T3 Code'}]);
  assert.deepEqual(v1Found.problems, []);
  assert.deepEqual(
    v1Found.projects.map(p => [p.path, p.from]),
    [[v1Repo, ['t3-code']]],
  );

  // Missing state*.sqlite when userdata has other files -> changed-format.
  const movedHome = realpathSync(
    mkdtempSync(join(tmpdir(), 'loop-import-t3-moved-')),
  );

  dirs.push(movedHome);
  mkdirSync(join(movedHome, '.t3', 'userdata'), {recursive: true});
  writeFileSync(join(movedHome, '.t3', 'userdata', 'settings.json'), '{}');

  const movedFound = findSetups(
    movedHome,
    {servers: [], folders: []},
    'darwin',
  );

  assert.deepEqual(movedFound.apps, [
    {id: 't3-code', name: 'T3 Code', unreadable: 'data'},
  ]);

  assert.deepEqual(movedFound.problems, [
    {app: 't3-code', problem: 'changed-format'},
  ]);

  // Missing projection_projects table -> changed-format.
  const schemaHome = realpathSync(
    mkdtempSync(join(tmpdir(), 'loop-import-t3-schema-')),
  );

  dirs.push(schemaHome);
  mkdirSync(join(schemaHome, '.t3', 'userdata'), {recursive: true});
  new DatabaseSync(
    join(schemaHome, '.t3', 'userdata', 'statev2.sqlite'),
  ).close();

  const schemaFound = findSetups(
    schemaHome,
    {servers: [], folders: []},
    'darwin',
  );

  assert.deepEqual(schemaFound.apps, [
    {id: 't3-code', name: 'T3 Code', unreadable: 'data'},
  ]);

  assert.deepEqual(schemaFound.problems, [
    {app: 't3-code', problem: 'changed-format'},
  ]);

  // Corrupt statev2.sqlite -> unreadable-database.
  const corruptHome = realpathSync(
    mkdtempSync(join(tmpdir(), 'loop-import-t3-corrupt-')),
  );

  dirs.push(corruptHome);
  mkdirSync(join(corruptHome, '.t3', 'userdata'), {recursive: true});
  writeFileSync(
    join(corruptHome, '.t3', 'userdata', 'statev2.sqlite'),
    'not a database',
  );

  const corruptFound = findSetups(
    corruptHome,
    {servers: [], folders: []},
    'darwin',
  );

  assert.deepEqual(corruptFound.apps, [
    {id: 't3-code', name: 'T3 Code', unreadable: 'data'},
  ]);

  assert.deepEqual(corruptFound.problems, [
    {app: 't3-code', problem: 'unreadable-database'},
  ]);
});

test('an app that throws never stops the ones after it', () => {
  const read: string[] = [];

  const problems = forEachApp(
    [
      ['cursor', false],
      ['orca', true],
      ['opencode', false],
    ],
    (app, broken) => {
      if (broken) throw new TypeError('/Users/someone/secret');
      read.push(app);
    },
  );

  assert.deepEqual(read, ['cursor', 'opencode']);
  assert.deepEqual(problems, [
    {app: 'orca', problem: 'unexpected-error (TypeError)'},
  ]);
});
