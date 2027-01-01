import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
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
  'apps/cli/package.json',
  'packages/protocol/src/constants/paths.ts',
  'packages/telemetry/src/config.ts',
  'packages/host/src/feedback/feedback-delivery.ts',
  'packages/host/src/data-lock.ts',
  'scripts/release-github.mjs',
  'scripts/smoke-win.mjs',
];

function createVerifyFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'boxy-sync-verify-'));

  for (const rel of VERIFY_FILES) {
    const dest = join(dir, rel);
    mkdirSync(dirname(dest), {recursive: true});
    cpSync(join(repoRoot, rel), dest);
  }

  // Stub brand.mjs so fixture tests can exercise --verify end-to-end.
  writeFileSync(
    join(dir, 'scripts/brand.mjs'),
    "if (!process.argv.includes('--check')) process.exit(1);\n",
  );

  return dir;
}

function mutateFile(rootDir, relPath, transform) {
  const fullPath = join(rootDir, relPath);
  const before = readFileSync(fullPath, 'utf8');
  const after = transform(before);
  assert.notEqual(after, before, `Expected mutation to change ${relPath}`);
  writeFileSync(fullPath, after);
}

function git(cwd, args) {
  return execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();
}

function commitFile(cwd, relPath, content, message) {
  const fullPath = join(cwd, relPath);
  mkdirSync(dirname(fullPath), {recursive: true});
  writeFileSync(fullPath, content);
  git(cwd, ['add', relPath]);
  git(cwd, ['commit', '-m', message]);
}

test('verifyForkInvariants passes all 7 invariants on current repository (with --skip-brand)', () => {
  const result = verifyForkInvariants({
    rootDir: repoRoot,
    runBrandCheck: false,
  });

  assert.equal(result.ok, true, JSON.stringify(result.failures));
  assert.equal(result.passed.length, 7);
});

test('CLI --verify passes end-to-end on clean fixture including brand.mjs --check', () => {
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
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('rejects each of the 7 broken fork invariants and failing brand check', () => {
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
      name: '2a: APP_DATA_DIR reverted to .n8n-werk',
      expectedId: '2-app-data-dir-isolated',
      mutate: dir =>
        mutateFile(dir, 'packages/protocol/src/constants/paths.ts', s =>
          s.replace("'.boxy'", "'.n8n-werk'"),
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
      name: '3: non-empty DEFAULT_POSTHOG_KEY',
      expectedId: '3-telemetry-disabled-by-default',
      mutate: dir =>
        mutateFile(dir, 'packages/telemetry/src/config.ts', s =>
          s.replace(
            "export const DEFAULT_POSTHOG_KEY: string = '';",
            "export const DEFAULT_POSTHOG_KEY: string = 'phc_upstream_key';",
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
          s.replace(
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
            'owner: bernajaber\n  repo: boxy',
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
      name: '5c: apps/cli/package.json bin renamed to werk',
      expectedId: '5-release-feed-and-cli-bin',
      mutate: dir =>
        mutateFile(dir, 'apps/cli/package.json', s =>
          s.replace('"boxy": "./dist/werk.mjs"', '"werk": "./dist/werk.mjs"'),
        ),
    },
    {
      name: '6: protocols missing boxy scheme',
      expectedId: '6-protocols-boxy-werk',
      mutate: dir =>
        mutateFile(dir, 'apps/desktop/electron-builder.yml', s =>
          s.replace('schemes: [boxy, werk]', 'schemes: [werk]'),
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
      name: '7b: smoke-win.mjs reverted to Uninstall n8n Werk.exe',
      expectedId: '7-windows-lock-smoke-and-no-signtool',
      mutate: dir =>
        mutateFile(dir, 'scripts/smoke-win.mjs', s =>
          s.replace('Uninstall Boxy.exe', 'Uninstall n8n Werk.exe'),
        ),
    },
    {
      name: '7c: signtoolOptions present in electron-builder.signed.yml',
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

test('detectUpstreamSync fetches into temp refs, measures merge-tree conflicts, alerts sensitive areas, and cleans up', () => {
  const root = mkdtempSync(join(tmpdir(), 'boxy-sync-detect-'));
  const upstreamBare = join(root, 'upstream.git');
  const upstreamWork = join(root, 'upstream-work');
  const forkWork = join(root, 'fork-work');

  try {
    git(root, ['init', '--bare', '-b', 'main', upstreamBare]);
    git(root, ['clone', upstreamBare, upstreamWork]);
    git(upstreamWork, ['config', 'user.email', 'test@example.com']);
    git(upstreamWork, ['config', 'user.name', 'Test']);

    commitFile(upstreamWork, 'shared.txt', 'base\n', 'base commit');
    git(upstreamWork, ['tag', 'v0.1.0']);
    git(upstreamWork, ['push', 'origin', 'main', '--tags']);
    const baseSha = git(upstreamWork, ['rev-parse', 'HEAD']);

    // Clone fork at base and add a local diverging change.
    git(root, ['clone', upstreamBare, forkWork]);
    git(forkWork, ['config', 'user.email', 'test@example.com']);
    git(forkWork, ['config', 'user.name', 'Test']);
    commitFile(forkWork, 'shared.txt', 'fork-change\n', 'fork commit');

    // Add two upstream tags: v0.1.1 (clean) and v0.1.2 (conflicting + sensitive files).
    commitFile(
      upstreamWork,
      '.github/workflows/ci.yml',
      'name: CI\n',
      'upstream ci change',
    );

    git(upstreamWork, ['tag', 'v0.1.1']);

    commitFile(upstreamWork, 'shared.txt', 'upstream-conflict\n', 'conflict');
    commitFile(
      upstreamWork,
      'packages/telemetry/src/config.ts',
      'export const DEFAULT_POSTHOG_KEY = "x";\n',
      'telemetry',
    );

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

    git(upstreamWork, ['tag', 'v0.1.2']);
    git(upstreamWork, ['push', 'origin', 'main', '--tags']);

    const forkHeadBefore = git(forkWork, ['rev-parse', 'HEAD']);
    const report = detectUpstreamSync({
      cwd: forkWork,
      upstream: upstreamBare,
      branch: 'main',
    });

    assert.equal(report.mergeBase, baseSha);
    assert.equal(report.localCommits, 1);
    assert.equal(report.pendingCommits, 6);

    const t1 = report.targets.find(t => t.label === 'v0.1.1');
    const t2 = report.targets.find(t => t.label === 'v0.1.2');
    assert.deepEqual(t1, {label: 'v0.1.1', commits: 1, conflicts: 0});
    assert.deepEqual(t2, {label: 'v0.1.2', commits: 6, conflicts: 1});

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

    // Checkout and temp refs remain completely clean.
    assert.equal(git(forkWork, ['rev-parse', 'HEAD']), forkHeadBefore);
    assert.equal(git(forkWork, ['status', '--porcelain']), '');
    assert.equal(git(forkWork, ['for-each-ref', 'refs/tmp/upstream-sync']), '');
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
