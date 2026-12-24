import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {
  BINDINGS,
  BindingBackend,
  type HostBinding,
  mergeProjectRecord,
  preserveProjectPaths,
} from '../src/data/host-bindings.ts';
import {MemoryBackend} from '../src/data/memory-backend.ts';
import {memoryStorage} from '../src/data/memory-storage.ts';
import {NotThreadOwner} from '../src/data/record.ts';
import {localRepos} from '../src/git/git.ts';
import {refreshRepoIdentities} from '../src/git/repo-identity.ts';
import {hostId} from '../src/host-id.ts';
import {connectInMemory, createHost, type Host} from '../src/index.ts';
import {
  normalizeLegacyDataPath,
  resolveStoredDataPath,
} from '../src/stores/portable-paths.ts';
import {testEnv} from './host-env.ts';

/** A checkout of `remote` in a fresh folder. */
function clone(remote: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-clone-')));
  execFileSync('git', ['init', '-q'], {cwd: dir});
  execFileSync('git', ['remote', 'add', 'origin', remote], {cwd: dir});

  return dir;
}

/** A host on its own data folder (so its own host id) whose workspace is the shared account records. */
async function computer(rows: MemoryBackend): Promise<Host> {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-host-')));
  mkdirSync(dataDir, {recursive: true});

  return createHost({
    env: testEnv(dataDir),
    loadCatalog: false,
    storage: {
      ...memoryStorage(),
      workspace: new BindingBackend(rows, hostId(dataDir)),
    },
  });
}

// A project is its repository: a second computer adding its own checkout joins the project, it doesn't make another.
test('a checkout of a repository the account already has joins its project on this host', async () => {
  const rows = new MemoryBackend();
  const laptop = await computer(rows);
  const mine = clone('git@github.com:acme/api.git');
  const onLaptop = connectInMemory(
    laptop.dispatcher(() => ({}) as never),
    laptop.events,
  );

  await onLaptop.invoke('createProject', {
    name: 'api',
    sources: [{kind: 'folder', path: mine}],
  });

  const project = laptop.context.store.projects[0]!;
  await refreshRepoIdentities(laptop.context.store, project.id);
  onLaptop.close();
  await laptop.dispose(1000);

  const desktop = await computer(rows);
  const theirs = desktop.context.store.projects;
  assert.equal(theirs.length, 1);
  const folder = theirs[0]!.sources[0]!;
  assert.equal(
    folder.kind === 'folder' && folder.path,
    '',
    'this computer has no folder for it yet',
  );

  const other = clone('https://github.com/acme/api');
  const onDesktop = connectInMemory(
    desktop.dispatcher(() => ({}) as never),
    desktop.events,
  );

  await onDesktop.invoke('createProject', {
    name: 'api copy',
    sources: [{kind: 'folder', path: other}],
  });

  assert.equal(desktop.context.store.projects.length, 1, 'no second project');
  assert.equal(desktop.context.store.activeProjectId, project.id);
  const bound = desktop.context.store.projects[0]!.sources[0]!;
  assert.equal(bound.kind === 'folder' && bound.path, other);

  // Each computer keeps its own folder for the project, and its own selection.
  const bindings = (await rows.load(BINDINGS)) as HostBinding[];
  assert.deepEqual(
    bindings.map(b => Object.values(b.sources)[0]).sort(),
    [mine, other].sort(),
  );

  assert.equal((await rows.load('selection')).length, 2);

  // A folder of another repository still makes its own project.
  const unrelated = clone('git@github.com:acme/web.git');
  await onDesktop.invoke('createProject', {
    name: 'web',
    sources: [{kind: 'folder', path: unrelated}],
  });

  assert.equal(desktop.context.store.projects.length, 2);

  onDesktop.close();
  await desktop.dispose(1000);
});

// One store, one writer per thread: the host that made a thread runs it, and another computer can't write its turns.
test('only the host that owns a thread writes its conversation', async () => {
  const rows = new MemoryBackend();
  const laptop = await computer(rows);
  const project = laptop.context.store.createProject({
    name: 'notes',
    sources: [
      {
        kind: 'folder',
        path: realpathSync(mkdtempSync(join(tmpdir(), 'loop-notes-'))),
      },
    ],
  });

  const thread = laptop.context.store.createThread(project.id, 'Plan', 'm');
  assert.equal(thread.owner?.hostId, laptop.context.store.file.hostId);
  const entry = {kind: 'step', events: []} as never;
  await laptop.context.store.appendJournal(thread.id, entry);
  await laptop.dispose(1000);

  const desktop = await computer(rows);
  const store = desktop.context.store;
  assert.ok(store.thread(thread.id), 'the desktop sees the thread');
  await assert.rejects(
    () => store.appendJournal(thread.id, entry),
    NotThreadOwner,
  );

  await assert.rejects(
    () => store.saveThread(thread.id, {history: [], events: []}),
    NotThreadOwner,
  );

  // Its own forks are its own.
  const fork = await store.forkThread(thread.id, 0, () => ({
    history: [],
    events: [],
  }));

  assert.equal(fork.owner?.hostId, store.file.hostId);
  await store.appendJournal(fork.id, entry);
  await desktop.dispose(1000);
});

test('mergeProjectRecord copies incoming local paths and worktree paths onto unbound slots while keeping existing paths', () => {
  const existing: {
    id: string;
    sources: {
      id: string;
      kind: 'folder';
      name: string;
      path: string;
      repo?: {remote: string};
    }[];
    worktrees: {id: string; repos: {repoRoot: string; path: string}[]}[];
  } = {
    id: 'p1',
    sources: [
      {id: 's1', kind: 'folder', name: 'app', path: ''},
      {id: 's2', kind: 'folder', name: 'docs', path: '/mac-a/docs'},
    ],
    worktrees: [
      {
        id: 'w1',
        repos: [{repoRoot: '', path: ''}],
      },
    ],
  };

  const incoming = {
    id: 'p1',
    sources: [
      {
        id: 's1',
        kind: 'folder' as const,
        name: 'app',
        path: '/mac-b/app',
        repo: {remote: 'https://github.com/acme/app'},
      },
      {id: 's2', kind: 'folder' as const, name: 'docs', path: '/mac-b/docs'},
    ],
    worktrees: [
      {
        id: 'w1',
        repos: [{repoRoot: '/mac-b/app', path: '/mac-b/wt/feat'}],
      },
    ],
  };

  const merged = mergeProjectRecord(incoming, existing);
  assert.ok(merged);
  assert.equal(merged.sources[0]?.path, '/mac-b/app');
  assert.equal(merged.sources[0]?.repo?.remote, 'https://github.com/acme/app');
  assert.equal(merged.sources[1]?.path, '/mac-a/docs');
  assert.equal(merged.worktrees?.[0]?.repos[0]?.repoRoot, '/mac-b/app');
  assert.equal(merged.worktrees?.[0]?.repos[0]?.path, '/mac-b/wt/feat');
});

test('mergeProjectRecord deduplicates folder sources with the same name across hosts and cleans existing duplicates', () => {
  const existing = {
    id: 'p-bot',
    sources: [
      {id: 's1', kind: 'folder' as const, name: 'bot-1', path: ''},
      {
        id: 's2',
        kind: 'folder' as const,
        name: 'bot-1',
        path: '/mac-a/bots/bot-1',
      },
    ],
  };

  const incoming = {
    id: 'p-bot',
    sources: [
      {
        id: 's3',
        kind: 'folder' as const,
        name: 'bot-1',
        path: '/mac-b/bots/bot-1',
      },
    ],
  };

  const merged = mergeProjectRecord(incoming, existing);
  assert.ok(merged);
  assert.equal(merged.sources.length, 1);
  assert.equal(merged.sources[0]?.id, 's1');
  assert.equal(merged.sources[0]?.name, 'bot-1');
  assert.equal(merged.sources[0]?.path, '/mac-a/bots/bot-1');
});

test('preserveProjectPaths deduplicates incoming folder sources and preserves local paths across remapped ids', () => {
  const incoming = {
    id: 'p1',
    sources: [
      {id: 's1', kind: 'folder' as const, name: 'rokura', path: ''},
      {id: 's2', kind: 'folder' as const, name: 'rokura', path: ''},
    ],
  };

  const existing = {
    id: 'p1',
    sources: [
      {
        id: 's2',
        kind: 'folder' as const,
        name: 'rokura',
        path: '/mac-b/rokura',
      },
    ],
  };

  const preserved = preserveProjectPaths(incoming, existing);
  assert.equal(preserved.sources.length, 1);
  assert.equal(preserved.sources[0]?.id, 's1');
  assert.equal(preserved.sources[0]?.path, '/mac-b/rokura');
});

test('BindingBackend heals duplicate folder sources on load and rebinds orphaned host bindings when another host collapsed them', async () => {
  const seed = {
    projects: [
      {
        id: 'p-bot',
        sources: [
          {id: 's1', kind: 'folder', name: 'bot-1'},
          {id: 's2', kind: 'folder', name: 'bot-1'},
          {id: 's3', kind: 'folder', name: 'bot-1'},
        ],
      },
    ],
    [BINDINGS]: [
      {
        id: 'host-a:p-bot',
        hostId: 'host-a',
        projectId: 'p-bot',
        sources: {s2: '/mac-a/bots/bot-1'},
        worktrees: {},
      },
      {
        id: 'host-b:p-bot',
        hostId: 'host-b',
        projectId: 'p-bot',
        sources: {s3: '/mac-b/bots/bot-1'},
        worktrees: {},
      },
    ],
  };

  const rows = new MemoryBackend(seed);

  const hostA = new BindingBackend(rows, 'host-a');
  const loadedA = (await hostA.load('projects')) as {
    id: string;
    sources: {id: string; name: string; path: string}[];
  }[];

  // Host A collapses duplicates onto s1 and carries its local path from s2 onto s1.
  assert.deepEqual(loadedA[0]?.sources, [
    {id: 's1', kind: 'folder', name: 'bot-1', path: '/mac-a/bots/bot-1'},
  ]);

  // Underlying account project record is now clean.
  const rawProjects = (await rows.load('projects')) as {
    id: string;
    sources: {id: string; name: string}[];
  }[];

  assert.equal(rawProjects[0]?.sources.length, 1);
  assert.equal(rawProjects[0]?.sources[0]?.id, 's1');

  // Host B loads after Host A already cleaned the account record: its orphaned s3 binding rebinds onto s1.
  const hostB = new BindingBackend(rows, 'host-b');
  const loadedB = (await hostB.load('projects')) as {
    id: string;
    sources: {id: string; name: string; path: string}[];
  }[];

  assert.deepEqual(loadedB[0]?.sources, [
    {id: 's1', kind: 'folder', name: 'bot-1', path: '/mac-b/bots/bot-1'},
  ]);

  // Host B's persisted binding now keys by s1 and drops dead s3.
  const rawBindings = (await rows.load(BINDINGS)) as {
    id: string;
    sources: Record<string, string>;
  }[];

  assert.deepEqual(rawBindings.find(b => b.id === 'host-b:p-bot')?.sources, {
    s1: '/mac-b/bots/bot-1',
  });
});

test('normalizeLegacyDataPath rewrites n8n Loop and Rokura managed subdirs cross-platform and leaves user folders untouched', () => {
  const macData = '/Users/me/Library/Application Support/Boxy';
  assert.equal(
    normalizeLegacyDataPath(
      '/Users/me/Library/Application Support/n8n Loop/worktrees/p1/w1/api',
      macData,
    ),
    '/Users/me/Library/Application Support/Boxy/worktrees/p1/w1/api',
  );

  assert.equal(
    normalizeLegacyDataPath(
      '/Users/me/Library/Application Support/n8n Loop/bots/bot-1',
      macData,
    ),
    '/Users/me/Library/Application Support/Boxy/bots/bot-1',
  );

  assert.equal(
    normalizeLegacyDataPath(
      '/Users/me/Library/Application Support/Rokura/worktrees/p1/w1/api',
      macData,
    ),
    '/Users/me/Library/Application Support/Boxy/worktrees/p1/w1/api',
  );

  // User folders and adopted worktrees outside managed subdirs stay untouched
  assert.equal(
    normalizeLegacyDataPath('/Users/me/code/n8n Loop/worktrees/foo', macData),
    '/Users/me/code/n8n Loop/worktrees/foo',
  );

  assert.equal(
    normalizeLegacyDataPath(
      '/Users/me/Library/Application Support/n8n Loop/worktrees-custom/foo',
      macData,
    ),
    '/Users/me/Library/Application Support/n8n Loop/worktrees-custom/foo',
  );

  // Fallback when dataDir is still n8n Loop is a no-op
  const fallbackData = '/Users/me/Library/Application Support/n8n Loop';
  assert.equal(
    normalizeLegacyDataPath(
      '/Users/me/Library/Application Support/n8n Loop/worktrees/p1/w1/api',
      fallbackData,
    ),
    '/Users/me/Library/Application Support/n8n Loop/worktrees/p1/w1/api',
  );

  // Windows paths normalize cleanly even when run on macOS/Linux
  const winData = 'C:\\Users\\me\\AppData\\Roaming\\Boxy';
  assert.equal(
    normalizeLegacyDataPath(
      'C:\\Users\\me\\AppData\\Roaming\\n8n Loop\\worktrees\\p1\\w1\\api',
      winData,
    ),
    'C:\\Users\\me\\AppData\\Roaming\\Boxy\\worktrees\\p1\\w1\\api',
  );

  assert.equal(
    resolveStoredDataPath('$data/bots/b1', winData),
    'C:\\Users\\me\\AppData\\Roaming\\Boxy\\bots\\b1',
  );
});

test('BindingBackend normalizes legacy n8n Loop worktree and bot paths on load and persists them only for this host', async () => {
  const rows = new MemoryBackend();
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'werk-bindings-')));
  const werkData = join(base, 'Boxy');
  const loopData = join(base, 'n8n Loop');
  mkdirSync(werkData, {recursive: true});

  try {
    await rows.write({
      projects: {
        put: [
          {
            id: 'p1',
            sources: [
              {id: 's-repo', kind: 'folder'},
              {id: 's-bot', kind: 'folder'},
            ],
            worktrees: [
              {
                id: 'w1',
                placement: 'local',
                repos: [{branch: 'feat'}],
              },
            ],
          },
        ],
        delete: [],
      },
      [BINDINGS]: {
        put: [
          {
            id: 'host-a:p1',
            hostId: 'host-a',
            projectId: 'p1',
            sources: {
              's-repo': '/Users/me/code/api',
              's-bot': join(loopData, 'bots', 'b1'),
            },
            worktrees: {
              w1: [
                {
                  repoRoot: '/Users/me/code/api',
                  path: join(loopData, 'worktrees', 'p1', 'w1', 'api'),
                },
              ],
            },
          },
          {
            id: 'host-b:p1',
            hostId: 'host-b',
            projectId: 'p1',
            sources: {
              's-repo': '/Users/other/code/api',
              's-bot': join(loopData, 'bots', 'b1'),
            },
            worktrees: {
              w1: [
                {
                  repoRoot: '/Users/other/code/api',
                  path: join(loopData, 'worktrees', 'p1', 'w1', 'api'),
                },
              ],
            },
          },
        ],
        delete: [],
      },
    });

    const backend = new BindingBackend(
      rows,
      'host-a',
      undefined,
      undefined,
      werkData,
    );

    const projects = (await backend.load('projects')) as {
      id: string;
      sources: {id: string; path: string}[];
      worktrees: {id: string; repos: {repoRoot: string; path: string}[]}[];
    }[];

    assert.equal(projects.length, 1);
    assert.equal(projects[0]!.sources[0]!.path, '/Users/me/code/api');
    assert.equal(projects[0]!.sources[1]!.path, join(werkData, 'bots', 'b1'));
    assert.equal(
      projects[0]!.worktrees[0]!.repos[0]!.path,
      join(werkData, 'worktrees', 'p1', 'w1', 'api'),
    );

    // Persisted rewrite updated only host-a; host-b remains untouched.
    const stored = (await rows.load(BINDINGS)) as HostBinding[];
    const hostA = stored.find(b => b.hostId === 'host-a')!;
    const hostB = stored.find(b => b.hostId === 'host-b')!;
    assert.equal(hostA.sources['s-bot'], join(werkData, 'bots', 'b1'));
    assert.equal(
      hostA.worktrees.w1![0]!.path,
      join(werkData, 'worktrees', 'p1', 'w1', 'api'),
    );

    assert.equal(hostB.sources['s-bot'], join(loopData, 'bots', 'b1'));
    assert.equal(
      hostB.worktrees.w1![0]!.path,
      join(loopData, 'worktrees', 'p1', 'w1', 'api'),
    );
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});

test('BindingBackend retries persisting normalized legacy bindings after a transient write failure', async () => {
  const inner = new MemoryBackend();
  const base = realpathSync(
    mkdtempSync(join(tmpdir(), 'werk-bindings-retry-')),
  );

  const werkData = join(base, 'Boxy');
  const loopData = join(base, 'n8n Loop');
  mkdirSync(werkData, {recursive: true});

  try {
    await inner.write({
      projects: {
        put: [{id: 'p1', sources: [{id: 's-bot', kind: 'folder'}]}],
        delete: [],
      },
      [BINDINGS]: {
        put: [
          {
            id: 'host-a:p1',
            hostId: 'host-a',
            projectId: 'p1',
            sources: {'s-bot': join(loopData, 'bots', 'b1')},
            worktrees: {},
          },
        ],
        delete: [],
      },
    });

    let failNextWrite = true;
    let writeCalls = 0;
    const flaky: typeof inner = {
      load: kind => inner.load(kind),
      write: async batch => {
        writeCalls++;

        if (failNextWrite) {
          failNextWrite = false;
          throw new Error('transient pg error');
        }

        return inner.write(batch);
      },
    } as typeof inner;

    const backend = new BindingBackend(
      flaky,
      'host-a',
      undefined,
      undefined,
      werkData,
    );

    // First load normalizes in memory even though persist fails.
    const first = (await backend.load('projects')) as {
      sources: {path: string}[];
    }[];

    assert.equal(first[0]!.sources[0]!.path, join(werkData, 'bots', 'b1'));
    assert.equal(writeCalls, 1);
    assert.equal(
      ((await inner.load(BINDINGS)) as HostBinding[])[0]!.sources['s-bot'],
      join(loopData, 'bots', 'b1'),
    );

    // Second load retries and persists.
    await backend.load('projects');
    assert.equal(writeCalls, 2);
    assert.equal(
      ((await inner.load(BINDINGS)) as HostBinding[])[0]!.sources['s-bot'],
      join(werkData, 'bots', 'b1'),
    );

    // Third load sees nothing left to rewrite.
    await backend.load('projects');
    assert.equal(writeCalls, 2);
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});

test('git.removeWorktree removes a repaired worktree when given a symlinked legacy n8n Loop path', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'werk-git-rm-')));
  const repo = join(base, 'repo');
  const werkData = join(base, 'Boxy');
  const loopData = join(base, 'n8n Loop');

  try {
    mkdirSync(repo, {recursive: true});
    mkdirSync(join(werkData, 'worktrees', 'p1', 'w1'), {recursive: true});
    symlinkSync(werkData, loopData);

    execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: repo});
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repo,
    });

    execFileSync('git', ['config', 'user.name', 'Test'], {cwd: repo});
    writeFileSync(join(repo, 'README.md'), 'hi\n');
    execFileSync('git', ['add', 'README.md'], {cwd: repo});
    execFileSync('git', ['commit', '-q', '-m', 'init'], {cwd: repo});

    const werkWtPath = join(werkData, 'worktrees', 'p1', 'w1', 'repo');
    const loopWtPath = join(loopData, 'worktrees', 'p1', 'w1', 'repo');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat', werkWtPath], {
      cwd: repo,
    });

    assert.ok(existsSync(werkWtPath));
    // Removing via the legacy symlinked path succeeds instead of failing or orphaning the checkout.
    await localRepos.removeWorktree(repo, loopWtPath);
    assert.equal(existsSync(werkWtPath), false);
    const remaining = await localRepos.listWorktrees(repo);
    assert.equal(remaining.length, 1);
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});
