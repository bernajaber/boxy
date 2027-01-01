import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  countMergeTreeConflicts,
  detectUpstreamSync,
  verifyForkInvariants,
} from './check-upstream-sync.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const scriptPath = fileURLToPath(
  new URL('./check-upstream-sync.mjs', import.meta.url),
);

const VERIFY_FILES = [
  'apps/desktop/electron-builder.yml',
  'apps/desktop/src/main/index.ts',
  'apps/desktop/src/main/updater.ts',
  'apps/desktop/src/renderer/src/features/settings/updates-tab.tsx',
  'apps/cli/package.json',
  'apps/cli/scripts/build.mjs',
  'packages/protocol/src/constants/paths.ts',
  'packages/telemetry/src/config.ts',
  'packages/host/src/feedback/feedback-delivery.ts',
  'packages/host/src/data-lock.ts',
  'scripts/release-github.mjs',
  'scripts/release-candidate.mjs',
  'scripts/install-linux.sh',
  'scripts/smoke-win.mjs',
];

const ISOLATED_GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

function createVerifyFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'boxy-sync-verify-'));
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';

  try {
    for (const rel of VERIFY_FILES) {
      const dest = join(dir, rel);
      mkdirSync(dirname(dest), {recursive: true});
      cpSync(join(repoRoot, rel), dest);
    }

    // Link workspace dependencies so probes in disposable fixtures resolve @n8n-werk/* imports without admin rights.
    const rootNodeModules = join(repoRoot, 'node_modules');
    const hostNodeModules = join(repoRoot, 'packages/host/node_modules');

    if (existsSync(rootNodeModules)) {
      symlinkSync(rootNodeModules, join(dir, 'node_modules'), linkType);
    }

    if (existsSync(hostNodeModules)) {
      symlinkSync(
        hostNodeModules,
        join(dir, 'packages/host/node_modules'),
        linkType,
      );
    }

    // Stub brand.mjs so fixture tests can exercise --verify end-to-end.
    writeFileSync(
      join(dir, 'scripts/brand.mjs'),
      "if (!process.argv.includes('--check')) process.exit(1);\n",
    );

    return dir;
  } catch (err) {
    rmSync(dir, {recursive: true, force: true});
    throw err;
  }
}

function mutateFile(rootDir, relPath, transform) {
  const fullPath = join(rootDir, relPath);
  const before = readFileSync(fullPath, 'utf8');
  const after = transform(before);
  assert.notEqual(after, before, `Expected mutation to change ${relPath}`);
  writeFileSync(fullPath, after);
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: ISOLATED_GIT_ENV,
  }).trim();
}

function configureIsolatedRepo(cwd) {
  git(cwd, ['config', 'user.email', 'test@example.com']);
  git(cwd, ['config', 'user.name', 'Test']);
  git(cwd, ['config', 'commit.gpgsign', 'false']);
  git(cwd, ['config', 'tag.gpgsign', 'false']);
  git(cwd, ['config', 'core.hooksPath', '/dev/null']);
}

function commitFile(cwd, relPath, content, message) {
  const fullPath = join(cwd, relPath);
  mkdirSync(dirname(fullPath), {recursive: true});
  writeFileSync(fullPath, content);
  git(cwd, ['add', relPath]);
  git(cwd, ['commit', '-m', message]);
}

test('countMergeTreeConflicts counts typed CONFLICT(...) without space and ignores Informational records', () => {
  const sample = [
    'abc123',
    '',
    '2',
    'a/file.ts',
    'b/file.ts',
    'CONFLICT(directory rename collision)',
    'CONFLICT(directory rename collision): a -> b',
    '1',
    'c/other.ts',
    'Informational',
    'Directory rename applied',
    '1',
    'd/mod.ts',
    'CONFLICT (contents)',
    'CONFLICT (content): Merge conflict in d/mod.ts',
    '',
  ].join('\0');

  assert.equal(countMergeTreeConflicts(sample), 2);
});

test('verifyForkInvariants passes all 7 invariants on current repository', () => {
  const result = verifyForkInvariants({
    rootDir: repoRoot,
    runBrandCheck: false,
  });

  assert.equal(result.ok, true, JSON.stringify(result.failures));
  assert.equal(result.passed.length, 7);
});

test('CLI --verify passes end-to-end on clean fixture and rejects --skip-brand', () => {
  const dir = createVerifyFixture();

  try {
    const res = spawnSync(
      process.execPath,
      [scriptPath, '--verify', '--root', dir, '--json'],
      {encoding: 'utf8'},
    );

    assert.equal(res.status, 0, res.stderr || res.stdout);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.verify.ok, true);
    assert.equal(parsed.verify.passed.length, 8);

    const bypass = spawnSync(
      process.execPath,
      [scriptPath, '--verify', '--skip-brand', '--root', dir],
      {encoding: 'utf8'},
    );

    assert.equal(bypass.status, 1);
    assert.match(bypass.stderr, /--skip-brand/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('rejects each of the 7 broken fork invariants, inactive comment decoys, and failing brand check', () => {
  const cases = [
    {
      name: '1a: wrong appId in electron-builder.yml',
      expectedId: '1-app-identity',
      mutate: dir =>
        mutateFile(dir, 'apps/desktop/electron-builder.yml', s =>
          s.replace('com.bernajaber.boxy', 'io.n8n.werk'),
        ),
    },
    {
      name: '1b: wrong productName in electron-builder.yml',
      expectedId: '1-app-identity',
      mutate: dir =>
        mutateFile(dir, 'apps/desktop/electron-builder.yml', s =>
          s.replace('productName: Boxy', 'productName: n8n Werk'),
        ),
    },
    {
      name: '2a: APP_DATA_DIR commented out and reverted to .n8n-werk',
      expectedId: '2-app-data-dir-isolated',
      mutate: dir =>
        mutateFile(dir, 'packages/protocol/src/constants/paths.ts', s =>
          s.replace(
            "export const APP_DATA_DIR = '.boxy';",
            "// export const APP_DATA_DIR = '.boxy';\nexport const APP_DATA_DIR = '.n8n-werk';",
          ),
        ),
    },
    {
      name: '2b: user-data-migration reintroduced in main/index.ts',
      expectedId: '2-app-data-dir-isolated',
      mutate: dir =>
        mutateFile(
          dir,
          'apps/desktop/src/main/index.ts',
          s => `import './user-data-migration';\n${s}`,
        ),
    },
    {
      name: '3: DEFAULT_POSTHOG_KEY commented out and non-empty active key',
      expectedId: '3-telemetry-disabled-by-default',
      mutate: dir =>
        mutateFile(dir, 'packages/telemetry/src/config.ts', s =>
          s.replace(
            "export const DEFAULT_POSTHOG_KEY: string = '';",
            "// export const DEFAULT_POSTHOG_KEY: string = '';\nexport const DEFAULT_POSTHOG_KEY: string = 'phc_upstream_key';",
          ),
        ),
    },
    {
      name: '4a: feedback delivery falls back to DEFAULT_FEEDBACK_URL',
      expectedId: '4-feedback-opt-in-no-fallback',
      mutate: dir =>
        mutateFile(dir, 'packages/host/src/feedback/feedback-delivery.ts', s =>
          s.replace(
            'const feedbackUrl = env.WERK_FEEDBACK_URL;',
            'const feedbackUrl = env.WERK_FEEDBACK_URL ?? DEFAULT_FEEDBACK_URL;',
          ),
        ),
    },
    {
      name: '4b: interview delivery falls back to DEFAULT_INTERVIEW_URL',
      expectedId: '4-feedback-opt-in-no-fallback',
      mutate: dir =>
        mutateFile(dir, 'packages/host/src/feedback/feedback-delivery.ts', s =>
          s
            .replace(
              'Boolean(env.WERK_INTERVIEW_URL) &&',
              'Boolean(env.WERK_INTERVIEW_URL ?? DEFAULT_INTERVIEW_URL) &&',
            )
            .replace(
              'url: env.WERK_INTERVIEW_URL,',
              'url: env.WERK_INTERVIEW_URL ?? DEFAULT_INTERVIEW_URL,',
            ),
        ),
    },
    {
      name: '5a: electron-builder.yml publish points to n8n-io/werk',
      expectedId: '5-release-feed-and-cli-bin',
      mutate: dir =>
        mutateFile(dir, 'apps/desktop/electron-builder.yml', s =>
          s.replace(
            /owner:\s*bernajaber\r?\n\s*repo:\s*boxy/,
            'owner: n8n-io\n  repo: werk',
          ),
        ),
    },
    {
      name: '5b: updater.ts RELEASES_URL points to n8n-io/werk',
      expectedId: '5-release-feed-and-cli-bin',
      mutate: dir =>
        mutateFile(dir, 'apps/desktop/src/main/updater.ts', s =>
          s.replace('bernajaber/boxy', 'n8n-io/werk'),
        ),
    },
    {
      name: '5c: updates-tab.tsx RELEASES_PAGE_URL points to n8n-io/werk',
      expectedId: '5-release-feed-and-cli-bin',
      mutate: dir =>
        mutateFile(
          dir,
          'apps/desktop/src/renderer/src/features/settings/updates-tab.tsx',
          s =>
            /const\s+RELEASES_PAGE_URL\s*=/.test(s)
              ? s.replace(
                  /const\s+RELEASES_PAGE_URL\s*=\s*['"][^'"]+['"]/,
                  "const RELEASES_PAGE_URL = 'https://github.com/n8n-io/werk/releases'",
                )
              : `${s}\nconst RELEASES_PAGE_URL = 'https://github.com/n8n-io/werk/releases';\n`,
        ),
    },
    {
      name: '5d: release-candidate.mjs points to n8n-io/werk',
      expectedId: '5-release-feed-and-cli-bin',
      mutate: dir =>
        mutateFile(dir, 'scripts/release-candidate.mjs', s =>
          s.replace(
            'https://github.com/bernajaber/boxy/releases',
            'https://github.com/n8n-io/werk/releases',
          ),
        ),
    },
    {
      name: '5e: apps/cli/package.json bin.boxy does not match built entry',
      expectedId: '5-release-feed-and-cli-bin',
      mutate: dir =>
        mutateFile(dir, 'apps/cli/package.json', s =>
          s.replace('"boxy": "./dist/werk.mjs"', '"boxy": "./dist/other.mjs"'),
        ),
    },
    {
      name: '5f: install-linux.sh single-quoted $REPO is not expanded',
      expectedId: '5-release-feed-and-cli-bin',
      mutate: dir =>
        mutateFile(dir, 'scripts/install-linux.sh', s =>
          s.replace(
            'APPIMAGE_URL="https://github.com/$REPO/releases/latest/download/Boxy-linux-x86_64.AppImage"',
            "APPIMAGE_URL='https://github.com/$REPO/releases/latest/download/Boxy-linux-x86_64.AppImage'",
          ),
        ),
    },
    {
      name: '6a: protocols missing boxy scheme',
      expectedId: '6-protocols-boxy-werk',
      mutate: dir =>
        mutateFile(dir, 'apps/desktop/electron-builder.yml', s =>
          s.replace('schemes: [boxy, werk]', 'schemes: [werk]'),
        ),
    },
    {
      name: '6b: protocols include extra n8n-loop scheme',
      expectedId: '6-protocols-boxy-werk',
      mutate: dir =>
        mutateFile(dir, 'apps/desktop/electron-builder.yml', s =>
          s.replace('schemes: [boxy, werk]', 'schemes: [boxy, werk, n8n-loop]'),
        ),
    },
    {
      name: '7a: WINDOWS_HOLDER_IMAGE missing boxy.exe',
      expectedId: '7-windows-lock-smoke-and-no-signtool',
      mutate: dir =>
        mutateFile(dir, 'packages/host/src/data-lock.ts', s =>
          s.replace('boxy|electron|node', 'n8n werk|electron|node'),
        ),
    },
    {
      name: '7b: WINDOWS_HOLDER_IMAGE is case-sensitive and rejects Boxy.exe',
      expectedId: '7-windows-lock-smoke-and-no-signtool',
      mutate: dir =>
        mutateFile(dir, 'packages/host/src/data-lock.ts', s =>
          s.replace(
            '(?:boxy|electron|node)\\.exe",/i;',
            '(?:boxy|electron|node)\\.exe",/;',
          ),
        ),
    },
    {
      name: '7c: smoke-win.mjs has Uninstall Boxy.exe only in a comment',
      expectedId: '7-windows-lock-smoke-and-no-signtool',
      mutate: dir =>
        mutateFile(dir, 'scripts/smoke-win.mjs', s =>
          s.replace(
            "join(installDir, 'Uninstall Boxy.exe')",
            "join(installDir, 'Uninstall n8n Werk.exe') // join(installDir, 'Uninstall Boxy.exe')",
          ),
        ),
    },
    {
      name: '7d: signtoolOptions present in electron-builder.signed.yml',
      expectedId: '7-windows-lock-smoke-and-no-signtool',
      mutate: dir =>
        writeFileSync(
          join(dir, 'apps/desktop/electron-builder.signed.yml'),
          'win:\n  signtoolOptions:\n    publisherName: CN=n8n GmbH\n',
        ),
    },
    {
      name: 'brand-check: scripts/brand.mjs --check fails',
      expectedId: 'brand-check',
      mutate: dir =>
        writeFileSync(join(dir, 'scripts/brand.mjs'), 'process.exit(1);\n'),
    },
  ];

  for (const tc of cases) {
    const dir = createVerifyFixture();

    try {
      tc.mutate(dir);
      const res = spawnSync(
        process.execPath,
        [scriptPath, '--verify', '--root', dir, '--json'],
        {encoding: 'utf8'},
      );

      assert.equal(res.status, 1, `Expected failure for ${tc.name}`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.verify.ok, false);
      assert.ok(
        parsed.verify.failures.some(f => f.id === tc.expectedId),
        `Expected ${tc.expectedId} in failures for ${tc.name}, got ${JSON.stringify(parsed.verify.failures)}`,
      );
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  }
});

test('detectUpstreamSync isolates FETCH_HEAD/remote-tracking refs/local tags, detects renames, measures conflicts, and cleans up', () => {
  const root = mkdtempSync(join(tmpdir(), 'boxy-sync-detect-'));
  const upstreamBare = join(root, 'upstream.git');
  const upstreamWork = join(root, 'upstream-work');
  const forkWork = join(root, 'fork-work');

  try {
    git(root, ['init', '--bare', '-b', 'main', upstreamBare]);
    git(root, ['clone', upstreamBare, upstreamWork]);
    configureIsolatedRepo(upstreamWork);

    commitFile(upstreamWork, 'shared.txt', 'base\n', 'base commit');
    commitFile(
      upstreamWork,
      'packages/telemetry/src/config.ts',
      'export const DEFAULT_POSTHOG_KEY = "x";\n',
      'telemetry base',
    );

    git(upstreamWork, ['tag', 'v0.1.0']);
    git(upstreamWork, ['push', 'origin', 'main', '--tags']);
    const baseSha = git(upstreamWork, ['rev-parse', 'HEAD']);

    // Clone fork at base, add a named remote with fetch refmap, local tag, FETCH_HEAD sentinel, and prune config.
    git(root, ['clone', upstreamBare, forkWork]);
    configureIsolatedRepo(forkWork);
    git(forkWork, ['remote', 'add', 'named-upstream', upstreamBare]);
    git(forkWork, ['fetch', 'named-upstream']);
    const namedRemoteMainBefore = git(forkWork, [
      'rev-parse',
      'refs/remotes/named-upstream/main',
    ]);

    git(forkWork, ['config', 'fetch.prune', 'true']);
    git(forkWork, ['config', 'fetch.pruneTags', 'true']);
    git(forkWork, ['tag', 'local-keep']);
    const fetchHeadPath = join(forkWork, '.git', 'FETCH_HEAD');
    writeFileSync(fetchHeadPath, 'keep-me\n');

    commitFile(forkWork, 'shared.txt', 'fork-change\n', 'fork commit');

    // Add two upstream tags: v0.1.1 (clean) and v0.1.2 (conflicting + sensitive rename & edits).
    commitFile(
      upstreamWork,
      '.github/workflows/ci.yml',
      'name: CI\n',
      'upstream ci change',
    );

    git(upstreamWork, ['tag', 'v0.1.1']);

    commitFile(upstreamWork, 'shared.txt', 'upstream-conflict\n', 'conflict');

    // Rename telemetry file out of its folder to verify rename alert coverage.
    mkdirSync(join(upstreamWork, 'packages/other'), {recursive: true});
    git(upstreamWork, [
      'mv',
      'packages/telemetry/src/config.ts',
      'packages/other/moved.ts',
    ]);

    git(upstreamWork, ['commit', '-m', 'rename telemetry']);

    commitFile(
      upstreamWork,
      'apps/desktop/electron-builder.yml',
      'appId: io.n8n.werk\n',
      'builder',
    );

    commitFile(
      upstreamWork,
      'packages/host/src/feedback/feedback-delivery.ts',
      'export const x = 1;\n',
      'feedback',
    );

    commitFile(
      upstreamWork,
      'apps/desktop/src/main/updater.ts',
      'export const u = 1;\n',
      'updater',
    );

    git(upstreamWork, ['tag', '-a', 'v0.1.2', '-m', 'annotated v0.1.2']);
    git(upstreamWork, ['push', 'origin', 'main', '--tags']);

    const v2CommitSha = git(upstreamWork, ['rev-parse', 'v0.1.2^{commit}']);
    const forkHeadBefore = git(forkWork, ['rev-parse', 'HEAD']);
    const report = detectUpstreamSync({
      cwd: forkWork,
      upstream: 'named-upstream',
      branch: 'main',
    });

    assert.equal(report.mergeBase, baseSha);
    assert.equal(report.localCommits, 1);
    assert.equal(report.pendingCommits, 6);

    const t1 = report.targets.find(t => t.label === 'v0.1.1');
    const t2 = report.targets.find(t => t.label === 'v0.1.2');

    assert.equal(t1?.commits, 1);
    assert.equal(t1?.conflicts, 0);
    assert.match(t1?.sha ?? '', /^[0-9a-f]{40}$/);
    assert.equal(t2?.commits, 6);
    assert.equal(t2?.conflicts, 1);
    assert.equal(t2?.sha, v2CommitSha);

    assert.deepEqual(report.alerts['ci.yml'], ['.github/workflows/ci.yml']);
    assert.deepEqual(report.alerts['electron-builder*.yml'], [
      'apps/desktop/electron-builder.yml',
    ]);

    assert.deepEqual(report.alerts.telemetry, [
      'packages/telemetry/src/config.ts',
    ]);

    assert.deepEqual(report.alerts.feedback, [
      'packages/host/src/feedback/feedback-delivery.ts',
    ]);

    assert.deepEqual(report.alerts.updater, [
      'apps/desktop/src/main/updater.ts',
    ]);

    // FETCH_HEAD, named-remote tracking ref, preexisting tags, checkout, and temp refs remain completely clean.
    assert.equal(readFileSync(fetchHeadPath, 'utf8'), 'keep-me\n');
    assert.equal(
      git(forkWork, ['rev-parse', 'refs/remotes/named-upstream/main']),
      namedRemoteMainBefore,
    );

    assert.equal(git(forkWork, ['tag', '-l', 'local-keep']), 'local-keep');
    assert.equal(git(forkWork, ['rev-parse', 'HEAD']), forkHeadBefore);
    assert.equal(git(forkWork, ['status', '--porcelain']), '');
    assert.equal(git(forkWork, ['for-each-ref', 'refs/tmp/upstream-sync']), '');
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
