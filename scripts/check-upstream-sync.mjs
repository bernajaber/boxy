// Detects upstream n8n-io/werk drift and verifies Boxy's 7 fork invariants.
// Usage:
//   node scripts/check-upstream-sync.mjs --detect [--upstream <url>] [--branch <name>] [--json]
//   node scripts/check-upstream-sync.mjs --verify [--root <dir>] [--json]
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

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

/**
 * Counts unique conflicted file paths from `git merge-tree --write-tree`
 * machine-readable stage entries (lines before the first blank line).
 */
function countMergeTreeConflicts(stdout) {
  const lines = stdout.split('\n');
  const paths = new Set();

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line === '') break;

    const match = /^\d+\s+[0-9a-f]+\s+[123]\t(.+)$/.exec(line);
    if (match) paths.add(match[1]);
  }

  return paths.size;
}

function measureMergeTarget({cwd, mergeBase, headRef, targetRef, label}) {
  const sha = git(['rev-parse', '--short', targetRef], {cwd}).stdout.trim();
  const commits = Number(
    git(['rev-list', '--count', `${mergeBase}..${targetRef}`], {
      cwd,
    }).stdout.trim(),
  );

  const tree = git(['merge-tree', '--write-tree', headRef, targetRef], {
    cwd,
    allowFailure: true,
  });

  if (tree.status !== 0 && tree.status !== 1) {
    const detail = (tree.stderr || tree.stdout || '').trim();
    throw new Error(
      `git merge-tree --write-tree failed for ${label} (status ${tree.status}): ${detail}`,
    );
  }

  const conflicts =
    tree.status === 0 ? 0 : countMergeTreeConflicts(tree.stdout);

  if (tree.status === 1 && conflicts === 0) {
    throw new Error(
      `git merge-tree --write-tree exited 1 for ${label} without machine-readable conflict entries`,
    );
  }

  return {label, sha, commits, conflicts};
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
 * Fetches upstream into temporary refs without touching FETCH_HEAD, existing refs/tags,
 * or the working tree, then measures merge-base, pending commits, per-tag merge-tree
 * conflicts, and changes in sensitive fork areas.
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
        '--no-write-fetch-head',
        '--no-prune',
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
      ['diff', '--no-renames', '--name-only', `${mergeBase}..${upstreamSha}`],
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

/**
 * Strips JS/TS `//` and block comments while preserving string and template literals.
 */
function stripJsComments(source) {
  let out = '';
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;

      while (i < source.length) {
        const c = source[i];
        out += c;

        if (c === '\\' && i + 1 < source.length) {
          out += source[i + 1];
          i += 2;
          continue;
        }

        i++;
        if (c === quote) break;
      }

      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;

      while (
        i < source.length &&
        !(source[i] === '*' && source[i + 1] === '/')
      ) {
        if (source[i] === '\n') out += '\n';
        i++;
      }

      i += 2;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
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

function runModuleCheck(modulePath, scriptBody) {
  const moduleUrl = pathToFileURL(modulePath).href;

  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      scriptBody.replace('__MODULE_URL__', moduleUrl),
    ],
    {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']},
  );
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
    const pathsTs = stripJsComments(
      readRepoFile(rootDir, 'packages/protocol/src/constants/paths.ts'),
    );

    if (
      !/export\s+const\s+APP_DATA_DIR(?:\s*:\s*string)?\s*=\s*(['"])\.boxy\1\s*;/.test(
        pathsTs,
      )
    ) {
      throw new Error(
        'packages/protocol/src/constants/paths.ts must export APP_DATA_DIR = ".boxy"',
      );
    }

    const mainIndex = stripJsComments(
      readRepoFile(rootDir, 'apps/desktop/src/main/index.ts'),
    );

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
    const telemetryPath = join(rootDir, 'packages/telemetry/src/config.ts');
    const telemetryConfig = stripJsComments(
      readRepoFile(rootDir, 'packages/telemetry/src/config.ts'),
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

    runModuleCheck(
      telemetryPath,
      `
      import assert from 'node:assert/strict';
      import {DEFAULT_POSTHOG_KEY, resolveNodeTelemetryConfig, resolveBrowserTelemetryConfig} from '__MODULE_URL__';
      assert.equal(DEFAULT_POSTHOG_KEY, '');
      assert.equal(resolveNodeTelemetryConfig({isProduction: true, env: {}}).enabled, false);
      assert.equal(resolveBrowserTelemetryConfig({isProduction: true, env: {}}).enabled, false);
      `,
    );
  });

  check('4-feedback-opt-in-no-fallback', () => {
    const feedbackPath = join(
      rootDir,
      'packages/host/src/feedback/feedback-delivery.ts',
    );

    readRepoFile(rootDir, 'packages/host/src/feedback/feedback-delivery.ts');

    runModuleCheck(
      feedbackPath,
      `
      import assert from 'node:assert/strict';
      import {createFeedbackDelivery, createInterviewDelivery} from '__MODULE_URL__';
      const noNetwork = async () => { throw new Error('unexpected network call'); };
      assert.equal(createFeedbackDelivery({}, noNetwork).configured, false);
      assert.equal(createFeedbackDelivery({WERK_FEEDBACK_URL: 'https://example.com/feedback'}, noNetwork).configured, true);
      assert.equal(createFeedbackDelivery({WERK_FEEDBACK_URL: 'https://example.com/feedback', WERK_FEEDBACK_ENABLED: 'false'}, noNetwork).configured, false);
      assert.equal(createInterviewDelivery({}, noNetwork).configured, false);
      assert.equal(createInterviewDelivery({WERK_INTERVIEW_URL: 'https://example.com/interview'}, noNetwork).configured, true);
      assert.equal(createInterviewDelivery({WERK_INTERVIEW_URL: 'https://example.com/interview', WERK_FEEDBACK_ENABLED: 'false'}, noNetwork).configured, false);
      `,
    );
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

    const updater = stripJsComments(
      readRepoFile(rootDir, 'apps/desktop/src/main/updater.ts'),
    );

    if (
      !/const\s+RELEASES_URL\s*=\s*(['"])https:\/\/api\.github\.com\/repos\/bernajaber\/boxy\/releases(?:\?[^'"]*)?\1\s*;/.test(
        updater,
      )
    ) {
      throw new Error(
        'apps/desktop/src/main/updater.ts RELEASES_URL must point to bernajaber/boxy',
      );
    }

    const releaseGithub = stripJsComments(
      readRepoFile(rootDir, 'scripts/release-github.mjs'),
    );

    if (
      !/export\s+const\s+repository\s*=\s*(['"])bernajaber\/boxy\1\s*;/.test(
        releaseGithub,
      )
    ) {
      throw new Error(
        'scripts/release-github.mjs repository must be bernajaber/boxy',
      );
    }

    const releaseCandidate = stripJsComments(
      readRepoFile(rootDir, 'scripts/release-candidate.mjs'),
    );

    if (
      !releaseCandidate.includes('https://github.com/bernajaber/boxy/releases')
    ) {
      throw new Error(
        'scripts/release-candidate.mjs must link to https://github.com/bernajaber/boxy/releases',
      );
    }

    const installLinux = readRepoFile(rootDir, 'scripts/install-linux.sh')
      .split('\n')
      .filter(line => !/^\s*#/.test(line))
      .join('\n');

    if (!/REPO=(['"])bernajaber\/boxy\1/.test(installLinux)) {
      throw new Error('scripts/install-linux.sh REPO must be bernajaber/boxy');
    }

    const cliPkg = JSON.parse(readRepoFile(rootDir, 'apps/cli/package.json'));

    if (
      !cliPkg.bin ||
      typeof cliPkg.bin.boxy !== 'string' ||
      cliPkg.bin.boxy.trim().length === 0 ||
      'werk' in cliPkg.bin
    ) {
      throw new Error(
        `apps/cli/package.json bin must map "boxy" to a non-empty entry (and omit "werk"), got ${JSON.stringify(cliPkg.bin)}`,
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
    const dataLock = stripJsComments(
      readRepoFile(rootDir, 'packages/host/src/data-lock.ts'),
    );

    const holderMatch =
      /const\s+WINDOWS_HOLDER_IMAGE\s*=\s*\/([^/\n]+)\/([gimsuy]*)\s*;/.exec(
        dataLock,
      );

    if (!holderMatch) {
      throw new Error(
        'packages/host/src/data-lock.ts must define WINDOWS_HOLDER_IMAGE regex',
      );
    }

    const holderRegex = new RegExp(holderMatch[1], holderMatch[2]);

    if (
      !holderRegex.test('"boxy.exe","123"') ||
      holderRegex.test('"n8n werk.exe","123"')
    ) {
      throw new Error(
        'packages/host/src/data-lock.ts WINDOWS_HOLDER_IMAGE must match boxy.exe and reject n8n werk.exe',
      );
    }

    const smokeWin = stripJsComments(
      readRepoFile(rootDir, 'scripts/smoke-win.mjs'),
    );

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

    if (
      smokeWin.includes('n8n Werk.exe') ||
      smokeWin.includes('Uninstall n8n Werk.exe')
    ) {
      throw new Error(
        'scripts/smoke-win.mjs must not reference n8n Werk.exe or Uninstall n8n Werk.exe',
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
    upstream: DEFAULT_UPSTREAM_URL,
    branch: DEFAULT_UPSTREAM_BRANCH,
    root: process.cwd(),
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '--detect') opts.detect = true;
    else if (arg === '--verify') opts.verify = true;
    else if (arg === '--json') opts.json = true;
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
      `  - ${target.label} (${target.sha}): ${target.commits} commits, ${target.conflicts} conflicts`,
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
        runBrandCheck: true,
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
