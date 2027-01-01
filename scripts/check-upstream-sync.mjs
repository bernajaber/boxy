// Detects upstream n8n-io/werk drift and verifies Boxy's 7 fork invariants.
// Usage:
//   node scripts/check-upstream-sync.mjs --detect [--upstream <url>] [--branch <name>] [--json]
//   node scripts/check-upstream-sync.mjs --verify [--root <dir>] [--skip-brand] [--json]
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import YAML from 'yaml';

export const DEFAULT_UPSTREAM_URL = 'https://github.com/n8n-io/werk.git';
export const DEFAULT_UPSTREAM_BRANCH = 'main';

const SENSITIVE_AREA_MATCHERS = [
  {area: 'ci.yml', test: file => /(?:^|\/)ci\.ya?ml$/.test(file)},
  {
    area: 'electron-builder*.yml',
    test: file => /electron-builder[^/]*\.ya?ml$/.test(file),
  },
  {area: 'telemetry', test: file => /(?:^|\/)telemetry(?:\/|$|\.)/.test(file)},
  {area: 'feedback', test: file => /(?:^|\/)feedback(?:\/|$|-|\.)/.test(file)},
  {area: 'updater', test: file => /(?:^|\/)updater(?:\/|$|\.)/.test(file)},
];

function git(args, {cwd, allowFailure = false} = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });

  if (result.error) throw result.error;

  if (result.status !== 0 && !allowFailure) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(`git ${args.join(' ')} failed: ${detail}`);
  }

  return result;
}

function parseSemverTag(name) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(name);
  if (!match) return null;

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ?? '',
  };
}

function compareTagNames(a, b) {
  const pa = parseSemverTag(a);
  const pb = parseSemverTag(b);

  if (pa && pb) {
    if (pa.major !== pb.major) return pa.major - pb.major;
    if (pa.minor !== pb.minor) return pa.minor - pb.minor;
    if (pa.patch !== pb.patch) return pa.patch - pb.patch;
    if (pa.pre === pb.pre) return 0;
    if (!pa.pre) return 1;
    if (!pb.pre) return -1;

    return pa.pre.localeCompare(pb.pre);
  }

  return a.localeCompare(b);
}

function countMergeTreeConflicts(stdout) {
  const lines = stdout.split('\n');
  const conflicts = lines.filter(line => line.startsWith('CONFLICT ('));

  return conflicts.length;
}

function measureMergeTarget({cwd, mergeBase, headRef, targetRef, label}) {
  const commits = Number(
    git(['rev-list', '--count', `${mergeBase}..${targetRef}`], {
      cwd,
    }).stdout.trim(),
  );

  const tree = git(['merge-tree', '--write-tree', headRef, targetRef], {
    cwd,
    allowFailure: true,
  });

  const conflictLines = countMergeTreeConflicts(tree.stdout);
  let conflicts = 0;

  if (tree.status !== 0) {
    conflicts = conflictLines > 0 ? conflictLines : 1;
  }

  return {label, commits, conflicts};
}

function cleanupTempRefs(cwd, prefix) {
  const listed = git(['for-each-ref', '--format=%(refname)', prefix], {
    cwd,
    allowFailure: true,
  });

  if (listed.status !== 0) return;

  for (const ref of listed.stdout.split('\n').filter(Boolean)) {
    git(['update-ref', '-d', ref], {cwd, allowFailure: true});
  }
}

/**
 * Fetches upstream into temporary refs without touching the working tree,
 * then measures merge-base, pending commits, per-tag merge-tree conflicts,
 * and changes in sensitive fork areas.
 */
export function detectUpstreamSync({
  cwd = process.cwd(),
  upstream = DEFAULT_UPSTREAM_URL,
  branch = DEFAULT_UPSTREAM_BRANCH,
  headRef = 'HEAD',
} = {}) {
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tempPrefix = `refs/tmp/upstream-sync/${token}`;
  const mainTempRef = `${tempPrefix}/heads/${branch}`;
  const tagsTempPrefix = `${tempPrefix}/tags`;

  try {
    git(
      [
        'fetch',
        '--no-tags',
        upstream,
        `+refs/heads/${branch}:${mainTempRef}`,
        `+refs/tags/*:${tagsTempPrefix}/*`,
      ],
      {cwd},
    );

    const headSha = git(['rev-parse', headRef], {cwd}).stdout.trim();
    const upstreamSha = git(['rev-parse', mainTempRef], {cwd}).stdout.trim();
    const mergeBase = git(['merge-base', headSha, upstreamSha], {
      cwd,
    }).stdout.trim();

    const pendingCommits = Number(
      git(['rev-list', '--count', `${mergeBase}..${upstreamSha}`], {
        cwd,
      }).stdout.trim(),
    );

    const localCommits = Number(
      git(['rev-list', '--count', `${mergeBase}..${headSha}`], {
        cwd,
      }).stdout.trim(),
    );

    const tagOutput = git(
      [
        'for-each-ref',
        '--format=%(refname)',
        `--merged=${upstreamSha}`,
        tagsTempPrefix,
      ],
      {cwd},
    ).stdout;

    const pendingTags = [];

    for (const ref of tagOutput.split('\n').filter(Boolean)) {
      const isMergedInHead =
        git(['merge-base', '--is-ancestor', ref, headSha], {
          cwd,
          allowFailure: true,
        }).status === 0;

      if (isMergedInHead) continue;

      const name = ref.slice(`${tagsTempPrefix}/`.length);
      pendingTags.push({name, ref});
    }

    pendingTags.sort((a, b) => compareTagNames(a.name, b.name));

    const targets = pendingTags.map(tag =>
      measureMergeTarget({
        cwd,
        mergeBase,
        headRef: headSha,
        targetRef: tag.ref,
        label: tag.name,
      }),
    );

    targets.push(
      measureMergeTarget({
        cwd,
        mergeBase,
        headRef: headSha,
        targetRef: upstreamSha,
        label: branch,
      }),
    );

    const changedFiles = git(
      ['diff', '--name-only', `${mergeBase}..${upstreamSha}`],
      {cwd},
    )
      .stdout.split('\n')
      .filter(Boolean);

    const alerts = {};

    for (const matcher of SENSITIVE_AREA_MATCHERS) {
      const matched = changedFiles.filter(matcher.test);
      if (matched.length > 0) alerts[matcher.area] = matched;
    }

    return {
      upstream,
      branch,
      head: headSha,
      upstreamHead: upstreamSha,
      mergeBase,
      localCommits,
      pendingCommits,
      targets,
      alerts,
    };
  } finally {
    cleanupTempRefs(cwd, tempPrefix);
  }
}

function readRepoFile(rootDir, relPath) {
  const fullPath = join(rootDir, relPath);

  if (!existsSync(fullPath)) {
    throw new Error(`Missing required file: ${relPath}`);
  }

  return readFileSync(fullPath, 'utf8');
}

function readElectronBuilderConfigs(rootDir) {
  const desktopDir = join(rootDir, 'apps/desktop');

  if (!existsSync(desktopDir)) {
    throw new Error('Missing directory: apps/desktop');
  }

  const names = readdirSync(desktopDir)
    .filter(name => /^electron-builder.*\.ya?ml$/.test(name))
    .sort();

  if (!names.includes('electron-builder.yml')) {
    throw new Error('Missing required file: apps/desktop/electron-builder.yml');
  }

  return names.map(name => {
    const relPath = `apps/desktop/${name}`;
    const raw = readRepoFile(rootDir, relPath);

    return {relPath, raw, parsed: YAML.parse(raw) ?? {}};
  });
}

function hasObjectKeyDeep(value, targetKey) {
  if (!value || typeof value !== 'object') return false;

  if (Array.isArray(value)) {
    return value.some(item => hasObjectKeyDeep(item, targetKey));
  }

  for (const [key, nested] of Object.entries(value)) {
    if (key === targetKey || hasObjectKeyDeep(nested, targetKey)) return true;
  }

  return false;
}

/**
 * Verifies all 7 Boxy fork invariants and runs `node scripts/brand.mjs --check`.
 */
export function verifyForkInvariants({
  rootDir = process.cwd(),
  runBrandCheck = true,
} = {}) {
  const failures = [];
  const passed = [];

  function check(id, fn) {
    try {
      fn();
      passed.push(id);
    } catch (err) {
      failures.push({
        id,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let builderConfigs = [];

  try {
    builderConfigs = readElectronBuilderConfigs(rootDir);
  } catch (err) {
    failures.push({
      id: 'electron-builder-load',
      reason: err instanceof Error ? err.message : String(err),
    });
  }

  const mainBuilder = builderConfigs.find(
    c => c.relPath === 'apps/desktop/electron-builder.yml',
  )?.parsed;

  check('1-app-identity', () => {
    if (!mainBuilder) {
      throw new Error('apps/desktop/electron-builder.yml could not be parsed');
    }

    if (mainBuilder.appId !== 'com.bernajaber.boxy') {
      throw new Error(
        `Expected appId "com.bernajaber.boxy", got ${JSON.stringify(mainBuilder.appId)}`,
      );
    }

    if (mainBuilder.productName !== 'Boxy') {
      throw new Error(
        `Expected productName "Boxy", got ${JSON.stringify(mainBuilder.productName)}`,
      );
    }
  });

  check('2-app-data-dir-isolated', () => {
    const pathsTs = readRepoFile(
      rootDir,
      'packages/protocol/src/constants/paths.ts',
    );

    if (
      !/export\s+const\s+APP_DATA_DIR(?:\s*:\s*string)?\s*=\s*['"]\.boxy['"]/.test(
        pathsTs,
      )
    ) {
      throw new Error(
        'packages/protocol/src/constants/paths.ts must export APP_DATA_DIR = ".boxy"',
      );
    }

    const mainIndex = readRepoFile(rootDir, 'apps/desktop/src/main/index.ts');

    if (/user-data-migration/.test(mainIndex)) {
      throw new Error(
        'apps/desktop/src/main/index.ts must not reference user-data-migration',
      );
    }

    if (!/\bAPP_DATA_DIR\b/.test(mainIndex)) {
      throw new Error('apps/desktop/src/main/index.ts must use APP_DATA_DIR');
    }
  });

  check('3-telemetry-disabled-by-default', () => {
    const telemetryConfig = readRepoFile(
      rootDir,
      'packages/telemetry/src/config.ts',
    );

    if (
      !/export\s+const\s+DEFAULT_POSTHOG_KEY(?:\s*:\s*string)?\s*=\s*(['"])\1\s*;/.test(
        telemetryConfig,
      )
    ) {
      throw new Error(
        'packages/telemetry/src/config.ts must define DEFAULT_POSTHOG_KEY as empty string',
      );
    }
  });

  check('4-feedback-opt-in-no-fallback', () => {
    const feedback = readRepoFile(
      rootDir,
      'packages/host/src/feedback/feedback-delivery.ts',
    );

    const feedbackBody = feedback.slice(
      feedback.indexOf('export function createFeedbackDelivery'),
    );

    if (feedbackBody === feedback) {
      throw new Error('createFeedbackDelivery function not found');
    }

    if (
      /(?:WERK_FEEDBACK_URL|feedbackUrl)\s*(?:\?\?|\|\|)\s*DEFAULT_FEEDBACK_URL/.test(
        feedbackBody,
      )
    ) {
      throw new Error(
        'createFeedbackDelivery must not fall back to DEFAULT_FEEDBACK_URL',
      );
    }

    if (/DEFAULT_INTERVIEW_URL/.test(feedbackBody)) {
      throw new Error(
        'createInterviewDelivery must not fall back to DEFAULT_INTERVIEW_URL',
      );
    }

    if (
      !/Boolean\(feedbackUrl\)/.test(feedbackBody) ||
      !/Boolean\(env\.WERK_INTERVIEW_URL\)/.test(feedbackBody)
    ) {
      throw new Error(
        'Feedback and interview delivery must remain strictly opt-in via env URLs',
      );
    }
  });

  check('5-release-feed-and-cli-bin', () => {
    if (!mainBuilder) {
      throw new Error('apps/desktop/electron-builder.yml could not be parsed');
    }

    const publish = mainBuilder.publish;

    if (
      !publish ||
      publish.provider !== 'github' ||
      publish.owner !== 'bernajaber' ||
      publish.repo !== 'boxy'
    ) {
      throw new Error(
        `electron-builder.yml publish must target bernajaber/boxy on GitHub, got ${JSON.stringify(publish)}`,
      );
    }

    const updater = readRepoFile(rootDir, 'apps/desktop/src/main/updater.ts');

    if (
      !/https:\/\/api\.github\.com\/repos\/bernajaber\/boxy\/releases/.test(
        updater,
      )
    ) {
      throw new Error(
        'apps/desktop/src/main/updater.ts RELEASES_URL must point to bernajaber/boxy',
      );
    }

    const releaseGithub = readRepoFile(rootDir, 'scripts/release-github.mjs');

    if (!/['"]bernajaber\/boxy['"]/.test(releaseGithub)) {
      throw new Error('scripts/release-github.mjs must target bernajaber/boxy');
    }

    const cliPkg = JSON.parse(readRepoFile(rootDir, 'apps/cli/package.json'));

    if (!cliPkg.bin || !('boxy' in cliPkg.bin) || 'werk' in cliPkg.bin) {
      throw new Error(
        `apps/cli/package.json bin must expose "boxy" (not "werk"), got ${JSON.stringify(cliPkg.bin)}`,
      );
    }
  });

  check('6-protocols-boxy-werk', () => {
    if (!mainBuilder) {
      throw new Error('apps/desktop/electron-builder.yml could not be parsed');
    }

    const protocols = Array.isArray(mainBuilder.protocols)
      ? mainBuilder.protocols
      : [];

    const hasBoth = protocols.some(
      p =>
        Array.isArray(p?.schemes) &&
        p.schemes.includes('boxy') &&
        p.schemes.includes('werk'),
    );

    if (!hasBoth) {
      throw new Error(
        `electron-builder.yml protocols must include schemes [boxy, werk], got ${JSON.stringify(protocols)}`,
      );
    }
  });

  check('7-windows-lock-smoke-and-no-signtool', () => {
    const dataLock = readRepoFile(rootDir, 'packages/host/src/data-lock.ts');
    const holderMatch = /const\s+WINDOWS_HOLDER_IMAGE\s*=\s*([^\n;]+)/.exec(
      dataLock,
    );

    if (!holderMatch || !/boxy/i.test(holderMatch[1])) {
      throw new Error(
        'packages/host/src/data-lock.ts WINDOWS_HOLDER_IMAGE must include boxy.exe',
      );
    }

    const smokeWin = readRepoFile(rootDir, 'scripts/smoke-win.mjs');

    if (!smokeWin.includes("join(installDir, 'Boxy.exe')")) {
      throw new Error(
        "scripts/smoke-win.mjs must check join(installDir, 'Boxy.exe')",
      );
    }

    if (!smokeWin.includes("join(installDir, 'Uninstall Boxy.exe')")) {
      throw new Error(
        "scripts/smoke-win.mjs must check join(installDir, 'Uninstall Boxy.exe')",
      );
    }

    for (const cfg of builderConfigs) {
      if (hasObjectKeyDeep(cfg.parsed, 'signtoolOptions')) {
        throw new Error(`${cfg.relPath} must not define signtoolOptions`);
      }
    }
  });

  if (runBrandCheck) {
    check('brand-check', () => {
      const brandScript = join(rootDir, 'scripts/brand.mjs');

      if (!existsSync(brandScript)) {
        throw new Error('Missing scripts/brand.mjs');
      }

      try {
        execFileSync(process.execPath, [brandScript, '--check'], {
          cwd: rootDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        const stdout = err?.stdout ? String(err.stdout).trim() : '';
        const stderr = err?.stderr ? String(err.stderr).trim() : '';
        throw new Error(
          `node scripts/brand.mjs --check failed${stdout || stderr ? `: ${stdout || stderr}` : ''}`,
        );
      }
    });
  }

  return {ok: failures.length === 0, passed, failures};
}

function parseArgs(argv) {
  const opts = {
    detect: false,
    verify: false,
    json: false,
    skipBrand: false,
    upstream: DEFAULT_UPSTREAM_URL,
    branch: DEFAULT_UPSTREAM_BRANCH,
    root: process.cwd(),
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '--detect') opts.detect = true;
    else if (arg === '--verify') opts.verify = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--skip-brand') opts.skipBrand = true;
    else if (arg === '--upstream' && argv[i + 1]) opts.upstream = argv[++i];
    else if (arg === '--branch' && argv[i + 1]) opts.branch = argv[++i];
    else if (arg === '--root' && argv[i + 1]) opts.root = resolve(argv[++i]);
    else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  if (!opts.detect && !opts.verify) {
    throw new Error('Specify --detect and/or --verify');
  }

  return opts;
}

function printDetectReport(report) {
  console.log(`Upstream: ${report.upstream} (${report.branch})`);
  console.log(`HEAD:        ${report.head}`);
  console.log(`Upstream:    ${report.upstreamHead}`);
  console.log(`Merge base:  ${report.mergeBase}`);
  console.log(
    `Drift:       ${report.pendingCommits} upstream commits pending, ${report.localCommits} Boxy-only commits`,
  );

  console.log('\nMerge-tree conflict curve:');

  for (const target of report.targets) {
    console.log(
      `  - ${target.label}: ${target.commits} commits, ${target.conflicts} conflicts`,
    );
  }

  const alertEntries = Object.entries(report.alerts);

  if (alertEntries.length === 0) {
    console.log('\nSensitive area alerts: none');
  } else {
    console.log('\nSensitive area alerts:');

    for (const [area, files] of alertEntries) {
      console.log(`  - ${area} (${files.length}): ${files.join(', ')}`);
    }
  }
}

function printVerifyReport(report) {
  console.log(
    `Fork invariants: ${report.passed.length} passed, ${report.failures.length} failed`,
  );

  for (const id of report.passed) {
    console.log(`  PASS ${id}`);
  }

  for (const failure of report.failures) {
    console.error(`  FAIL ${failure.id}: ${failure.reason}`);
  }
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const output = {};

    if (opts.detect) {
      output.detect = detectUpstreamSync({
        cwd: opts.root,
        upstream: opts.upstream,
        branch: opts.branch,
      });

      if (!opts.json) printDetectReport(output.detect);
    }

    if (opts.verify) {
      output.verify = verifyForkInvariants({
        rootDir: opts.root,
        runBrandCheck: !opts.skipBrand,
      });

      if (!opts.json) printVerifyReport(output.verify);
      if (!output.verify.ok) process.exitCode = 1;
    }

    if (opts.json) {
      console.log(JSON.stringify(output, null, 2));
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
