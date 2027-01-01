import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mock, test} from 'node:test';

const setPathCalls: Array<[string, string]> = [];
let mockedUserData = '';

// DevData imports `app` from electron, which isn't available under plain node.
mock.module('electron', {
  namedExports: {
    app: {
      getPath: () => mockedUserData,
      setPath: (name: string, value: string) => {
        setPathCalls.push([name, value]);
        if (name === 'userData') mockedUserData = value;
      },
    },
  },
});

// Loaded after the mock, so it gets it.
const load = () => import('../src/main/dev-data.ts');

function makeDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('cloneStableData copies app state and skips locks, caches, worktrees, and pg-set-aside', async () => {
  const {cloneStableData} = await load();
  const root = makeDir('loop-clone-');

  try {
    const stable = join(root, 'stable');
    const dest = join(root, 'dest');

    mkdirSync(join(stable, 'threads'), {recursive: true});
    mkdirSync(join(stable, 'database', 'pg'), {recursive: true});
    mkdirSync(join(stable, 'database', 'pg-set-aside'), {recursive: true});
    mkdirSync(join(stable, 'worktrees', 'p1'), {recursive: true});
    mkdirSync(join(stable, 'Cache'), {recursive: true});

    writeFileSync(join(stable, 'settings.json'), '{"policy":"ask"}');
    writeFileSync(join(stable, 'workspace.json'), '{"threads":[]}');
    writeFileSync(join(stable, 'host-id'), 'host_test1234');
    writeFileSync(join(stable, 'host.lock'), '{"pid":1,"boot":1}');
    writeFileSync(join(stable, 'threads', 't1.json'), '{"id":"t1"}');
    writeFileSync(join(stable, 'database', 'in-use'), '{"at":"2026-01-01"}');
    writeFileSync(join(stable, 'database', 'pg', 'PG_VERSION'), '17\n');
    writeFileSync(join(stable, 'database', 'pg', 'postmaster.pid'), '-42\n');
    writeFileSync(join(stable, 'database', 'pg-set-aside', 'old'), 'x');
    writeFileSync(join(stable, 'worktrees', 'p1', 'file.txt'), 'wt');
    writeFileSync(join(stable, 'Cache', 'blob'), 'cache');

    cloneStableData(stable, dest);

    assert.equal(
      readFileSync(join(dest, 'settings.json'), 'utf8'),
      '{"policy":"ask"}',
    );

    assert.equal(
      readFileSync(join(dest, 'workspace.json'), 'utf8'),
      '{"threads":[]}',
    );

    assert.equal(readFileSync(join(dest, 'host-id'), 'utf8'), 'host_test1234');
    assert.equal(
      readFileSync(join(dest, 'threads', 't1.json'), 'utf8'),
      '{"id":"t1"}',
    );

    assert.equal(
      readFileSync(join(dest, 'database', 'in-use'), 'utf8'),
      '{"at":"2026-01-01"}',
    );

    assert.equal(
      readFileSync(join(dest, 'database', 'pg', 'PG_VERSION'), 'utf8'),
      '17\n',
    );

    assert.equal(existsSync(join(dest, 'host.lock')), false);
    assert.equal(
      existsSync(join(dest, 'database', 'pg', 'postmaster.pid')),
      false,
    );

    assert.equal(existsSync(join(dest, 'database', 'pg-set-aside')), false);
    assert.equal(existsSync(join(dest, 'worktrees')), false);
    assert.equal(existsSync(join(dest, 'Cache')), false);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test('DevData.cloneFromStable creates a selectable profile without touching stable', async () => {
  const {DevData} = await load();
  const root = makeDir('loop-devdata-');

  try {
    const stable = join(root, 'n8n Loop');
    const own = join(root, 'n8n Loop Dev');
    mkdirSync(join(stable, 'threads'), {recursive: true});
    writeFileSync(join(stable, 'settings.json'), '{"policy":"yolo"}');
    writeFileSync(join(stable, 'host.lock'), '{"pid":99999,"boot":1}');
    writeFileSync(join(stable, 'threads', 'a.json'), '{}');

    const dev = new DevData(own, stable);
    const id = dev.cloneFromStable();

    assert.match(id, /^stable-/);
    assert.equal(dev.active, id);
    assert.equal(dev.target(), join(`${stable} Dev Profiles`, id));
    assert.equal(existsSync(join(dev.target(), 'settings.json')), true);
    assert.equal(existsSync(join(dev.target(), 'host.lock')), false);
    assert.equal(existsSync(join(stable, 'host.lock')), true);

    const state = dev.state();
    assert.equal(state.onStable, false);
    assert.equal(state.profiles.length, 1);
    assert.equal(state.profiles[0]?.id, id);
    assert.match(state.profiles[0]?.name ?? '', /^Clone of stable · /);
    assert.equal(state.profiles[0]?.threads, 1);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test('explicit --user-data-dir is pinned and ignores active dev profiles in appData', async () => {
  const {DevData, resolveDevDataDirs} = await load();
  const root = makeDir('loop-explicit-userdata-');

  try {
    const appDataDir = join(root, 'Application Support');
    const legacyDevDir = join(appDataDir, 'n8n Loop Dev');
    const legacyProfilesDir = join(appDataDir, 'n8n Loop Dev Profiles');
    const activeProfileDir = join(legacyProfilesDir, 'fresh-2026-01-01');
    const explicitDir = join(root, 'tmp-verify', 'data');

    mkdirSync(legacyDevDir, {recursive: true});
    mkdirSync(activeProfileDir, {recursive: true});
    mkdirSync(explicitDir, {recursive: true});
    writeFileSync(
      join(legacyProfilesDir, 'active.json'),
      JSON.stringify({id: 'fresh-2026-01-01'}),
    );

    setPathCalls.length = 0;
    mockedUserData = explicitDir;

    const dirs = resolveDevDataDirs({
      appDataDir,
      userDataDir: explicitDir,
      explicitUserData: true,
    });

    assert.equal(dirs.own, explicitDir);
    assert.equal(dirs.pinned, true);
    assert.notEqual(dirs.root, legacyProfilesDir);

    const dev = new DevData(dirs.own, dirs.stable, dirs.root, {
      pinned: dirs.pinned,
    });

    assert.equal(dev.active, null);
    assert.equal(dev.target(), explicitDir);
    dev.apply();
    assert.deepEqual(setPathCalls, []);
    assert.equal(mockedUserData, explicitDir);
    assert.equal(dev.state().path, explicitDir);
    assert.deepEqual(dev.state().profiles, []);
    assert.equal(dev.isPinned, true);
    assert.throws(() => dev.createFresh(), /--user-data-dir/);
    assert.throws(() => dev.cloneFromStable(), /--user-data-dir/);
    assert.throws(() => dev.select(null), /--user-data-dir/);
    assert.throws(() => dev.useStable(true), /--user-data-dir/);
    assert.throws(() => dev.remove('fresh-2026-01-01'), /--user-data-dir/);
    assert.equal(existsSync(dirs.root), false);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test('default dev startup uses Boxy Dev and ignores existing n8n Loop Dev folders', async () => {
  const {DevData, resolveDevDataDirs} = await load();
  const root = makeDir('loop-default-devdata-');

  try {
    const appDataDir = join(root, 'Application Support');
    const userDataDir = join(appDataDir, 'Boxy');
    const expectedDevDir = join(appDataDir, 'Boxy Dev');
    const expectedProfilesDir = join(appDataDir, 'Boxy Dev Profiles');
    const legacyDevDir = join(appDataDir, 'n8n Loop Dev');
    const legacyProfilesDir = join(appDataDir, 'n8n Loop Dev Profiles');
    const legacyActiveProfileDir = join(legacyProfilesDir, 'fresh-2026-01-01');

    mkdirSync(legacyDevDir, {recursive: true});
    mkdirSync(legacyActiveProfileDir, {recursive: true});
    writeFileSync(
      join(legacyProfilesDir, 'active.json'),
      JSON.stringify({id: 'fresh-2026-01-01'}),
    );

    setPathCalls.length = 0;
    mockedUserData = userDataDir;

    const dirs = resolveDevDataDirs({
      appDataDir,
      userDataDir,
      explicitUserData: false,
    });

    assert.equal(dirs.own, expectedDevDir);
    assert.equal(dirs.root, expectedProfilesDir);
    assert.equal(dirs.pinned, false);

    const dev = new DevData(dirs.own, dirs.stable, dirs.root, {
      pinned: dirs.pinned,
    });

    assert.equal(dev.active, null);
    assert.equal(dev.target(), expectedDevDir);
    dev.apply();
    assert.deepEqual(setPathCalls, [['userData', expectedDevDir]]);
    assert.equal(mockedUserData, expectedDevDir);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
