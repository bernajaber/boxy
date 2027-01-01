// Detects upstream n8n-io/werk drift and verifies Boxy's 7 fork invariants.
// Usage:
//   node scripts/check-upstream-sync.mjs --detect [--upstream <url>] [--branch <name>] [--json]
//   node scripts/check-upstream-sync.mjs --verify [--root <dir>] [--json]
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

import ts from 'typescript';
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
    env: {...process.env, LC_ALL: 'C', LANG: 'C'},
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
 * Counts conflict records from `git merge-tree --write-tree -z` NUL-delimited output,
 * handling directory-rename conflicts, submodule conflicts, and multi-stage renames.
 */
export function countMergeTreeConflicts(stdout) {
  const tokens = stdout.split('\0');
  let i = 1; // skip tree OID

  while (i < tokens.length && tokens[i] !== '') i++;
  i++; // skip empty separator between staged entries and conflict records

  let conflicts = 0;

  while (i < tokens.length && tokens[i] !== '') {
    const pathCount = Number(tokens[i]);

    if (!Number.isInteger(pathCount) || pathCount < 0) break;

    i += 1 + pathCount;
    const conflictType = tokens[i] ?? '';
    i += 2; // skip conflictType and conflictMessage

    if (/^CONFLICT\s*\(/.test(conflictType)) conflicts++;
  }

  return conflicts;
}

function assertGitVersionAtLeast(cwd, minMajor, minMinor) {
  const versionOut = git(['--version'], {cwd}).stdout.trim();
  const match = /git version (\d+)\.(\d+)/.exec(versionOut);

  if (!match) {
    throw new Error(`Unable to parse git version from "${versionOut}"`);
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);

  if (major < minMajor || (major === minMajor && minor < minMinor)) {
    throw new Error(
      `git >= ${minMajor}.${minMinor} is required for merge-tree -z conflict records (found ${major}.${minor})`,
    );
  }
}

function measureMergeTarget({cwd, mergeBase, headRef, targetRef, label}) {
  const sha = git(['rev-parse', `${targetRef}^{commit}`], {cwd}).stdout.trim();
  const commits = Number(
    git(['rev-list', '--count', `${mergeBase}..${targetRef}`], {
      cwd,
    }).stdout.trim(),
  );

  const tree = git(['merge-tree', '--write-tree', '-z', headRef, targetRef], {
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
      `git merge-tree --write-tree exited 1 for ${label} without conflict records`,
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

function resolveUpstreamUrl(cwd, upstream) {
  const remoteUrl = git(['remote', 'get-url', upstream], {
    cwd,
    allowFailure: true,
  });

  if (remoteUrl.status === 0 && remoteUrl.stdout.trim()) {
    return remoteUrl.stdout.trim();
  }

  return upstream;
}

/**
 * Fetches upstream by resolved URL into temporary refs without touching FETCH_HEAD,
 * remote-tracking refs, existing tags, or the working tree, then measures merge-base,
 * pending commits, per-tag merge-tree conflicts, and changes in sensitive fork areas.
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
  const fetchSource = resolveUpstreamUrl(cwd, upstream);

  assertGitVersionAtLeast(cwd, 2, 39);

  try {
    git(
      [
        '-c',
        'fetch.prune=false',
        '-c',
        'fetch.pruneTags=false',
        'fetch',
        '--no-write-fetch-head',
        '--no-prune',
        '--no-tags',
        fetchSource,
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

function parseTsSource(relPath, content) {
  return ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);
}

function visitAst(node, fn) {
  fn(node);
  ts.forEachChild(node, child => visitAst(child, fn));
}

function findVariableDeclaration(sourceFile, name, {exported = false} = {}) {
  let found = null;

  visitAst(sourceFile, node => {
    if (found) return;

    if (ts.isVariableStatement(node)) {
      if (exported) {
        const isExported = node.modifiers?.some(
          m => m.kind === ts.SyntaxKind.ExportKeyword,
        );

        if (!isExported) return;
      }

      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name) {
          found = decl;

          return;
        }
      }
    }
  });

  return found;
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

function runIsolatedProbe(modulePath, scriptBody) {
  const moduleUrl = pathToFileURL(modulePath).href;
  const prelude = `
    import http from 'node:http';
    import https from 'node:https';
    import {syncBuiltinESMExports} from 'node:module';
    const blockAmbient = name => () => { throw new Error('ambient ' + name + ' blocked during probe'); };
    globalThis.fetch = blockAmbient('fetch');
    http.request = blockAmbient('http.request');
    http.get = blockAmbient('http.get');
    https.request = blockAmbient('https.request');
    https.get = blockAmbient('https.get');
    syncBuiltinESMExports();
  `;

  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `${prelude}\n${scriptBody.replace('__MODULE_URL__', moduleUrl)}`,
    ],
    {
      encoding: 'utf8',
      timeout: 5000,
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'production',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
}

function verifyCliBinEntry(rootDir) {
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

  const cliBuildPath = join(rootDir, 'apps/cli/scripts/build.mjs');

  if (!existsSync(cliBuildPath)) {
    throw new Error('Missing required file: apps/cli/scripts/build.mjs');
  }

  const cliBuildAst = parseTsSource(
    'apps/cli/scripts/build.mjs',
    readFileSync(cliBuildPath, 'utf8'),
  );

  const outfileDecl = findVariableDeclaration(cliBuildAst, 'outfile');
  let expectedEntry = 'dist/werk.mjs';

  if (
    outfileDecl?.initializer &&
    ts.isCallExpression(outfileDecl.initializer)
  ) {
    const args = outfileDecl.initializer.arguments;
    const lastArg = args[args.length - 1];

    if (lastArg && ts.isStringLiteral(lastArg)) {
      expectedEntry = lastArg.text;
    }
  }

  const normalizedBin = cliPkg.bin.boxy.replace(/^\.\//, '');

  if (normalizedBin !== expectedEntry) {
    throw new Error(
      `apps/cli/package.json bin.boxy (${cliPkg.bin.boxy}) must match built CLI entry (${expectedEntry})`,
    );
  }
}

function verifyReleaseDestinations(rootDir, mainBuilder) {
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

  const updaterAst = parseTsSource(
    'apps/desktop/src/main/updater.ts',
    readRepoFile(rootDir, 'apps/desktop/src/main/updater.ts'),
  );

  const releasesUrlDecl = findVariableDeclaration(updaterAst, 'RELEASES_URL');

  if (
    !releasesUrlDecl?.initializer ||
    !ts.isStringLiteral(releasesUrlDecl.initializer) ||
    !releasesUrlDecl.initializer.text.startsWith(
      'https://api.github.com/repos/bernajaber/boxy/releases',
    )
  ) {
    throw new Error(
      'apps/desktop/src/main/updater.ts RELEASES_URL must point to bernajaber/boxy',
    );
  }

  const updatesTabPath = join(
    rootDir,
    'apps/desktop/src/renderer/src/features/settings/updates-tab.tsx',
  );

  if (existsSync(updatesTabPath)) {
    const updatesTabAst = parseTsSource(
      'apps/desktop/src/renderer/src/features/settings/updates-tab.tsx',
      readFileSync(updatesTabPath, 'utf8'),
    );

    const releasesPageUrlDecl = findVariableDeclaration(
      updatesTabAst,
      'RELEASES_PAGE_URL',
    );

    if (
      releasesPageUrlDecl &&
      (!releasesPageUrlDecl.initializer ||
        !ts.isStringLiteral(releasesPageUrlDecl.initializer) ||
        !/^https:\/\/github\.com\/bernajaber\/boxy\/releases(?:\/latest)?$/.test(
          releasesPageUrlDecl.initializer.text,
        ))
    ) {
      throw new Error(
        'apps/desktop/src/renderer/src/features/settings/updates-tab.tsx RELEASES_PAGE_URL must point to bernajaber/boxy releases',
      );
    }
  }

  const releaseGithubAst = parseTsSource(
    'scripts/release-github.mjs',
    readRepoFile(rootDir, 'scripts/release-github.mjs'),
  );

  const repoDecl = findVariableDeclaration(releaseGithubAst, 'repository', {
    exported: true,
  });

  if (
    !repoDecl?.initializer ||
    !ts.isStringLiteral(repoDecl.initializer) ||
    repoDecl.initializer.text !== 'bernajaber/boxy'
  ) {
    throw new Error(
      'scripts/release-github.mjs repository must be bernajaber/boxy',
    );
  }

  const releaseCandidateAst = parseTsSource(
    'scripts/release-candidate.mjs',
    readRepoFile(rootDir, 'scripts/release-candidate.mjs'),
  );

  let hasCandidateReleaseLink = false;

  visitAst(releaseCandidateAst, node => {
    if (
      ts.isFunctionDeclaration(node) &&
      node.name?.text === 'automaticNotes'
    ) {
      visitAst(node, inner => {
        if (ts.isReturnStatement(inner) && inner.expression) {
          visitAst(inner.expression, expr => {
            if (
              ts.isStringLiteral(expr) &&
              expr.text.includes('https://github.com/bernajaber/boxy/releases')
            ) {
              hasCandidateReleaseLink = true;
            }
          });
        }
      });
    }
  });

  if (!hasCandidateReleaseLink) {
    throw new Error(
      'scripts/release-candidate.mjs automaticNotes must return https://github.com/bernajaber/boxy/releases',
    );
  }

  const installLinux = readRepoFile(rootDir, 'scripts/install-linux.sh')
    .split('\n')
    .filter(line => !/^\s*#/.test(line))
    .join('\n');

  if (!/^\s*REPO=(['"])bernajaber\/boxy\1/m.test(installLinux)) {
    throw new Error('scripts/install-linux.sh REPO must be bernajaber/boxy');
  }

  if (
    !/^\s*APPIMAGE_URL=(?:"https:\/\/github\.com\/(?:\$REPO|\$\{REPO\}|bernajaber\/boxy)\/releases\/[^"]*"|'https:\/\/github\.com\/bernajaber\/boxy\/releases\/[^']*')/m.test(
      installLinux,
    )
  ) {
    throw new Error(
      'scripts/install-linux.sh APPIMAGE_URL must expand to bernajaber/boxy releases',
    );
  }

  if (
    !/^\s*ICON_URL=(?:"https:\/\/raw\.githubusercontent\.com\/(?:\$REPO|\$\{REPO\}|bernajaber\/boxy)\/[^"]*"|'https:\/\/raw\.githubusercontent\.com\/bernajaber\/boxy\/[^']*')/m.test(
      installLinux,
    )
  ) {
    throw new Error(
      'scripts/install-linux.sh ICON_URL must expand to bernajaber/boxy',
    );
  }

  verifyCliBinEntry(rootDir);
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
    const pathsAst = parseTsSource(
      'packages/protocol/src/constants/paths.ts',
      readRepoFile(rootDir, 'packages/protocol/src/constants/paths.ts'),
    );

    const appDataDecl = findVariableDeclaration(pathsAst, 'APP_DATA_DIR', {
      exported: true,
    });

    if (
      !appDataDecl?.initializer ||
      !ts.isStringLiteral(appDataDecl.initializer) ||
      appDataDecl.initializer.text !== '.boxy'
    ) {
      throw new Error(
        'packages/protocol/src/constants/paths.ts must export APP_DATA_DIR = ".boxy"',
      );
    }

    const mainAst = parseTsSource(
      'apps/desktop/src/main/index.ts',
      readRepoFile(rootDir, 'apps/desktop/src/main/index.ts'),
    );

    let hasMigrationRef = false;
    let usesAppDataDir = false;

    visitAst(mainAst, node => {
      if (
        (ts.isStringLiteral(node) ||
          ts.isNoSubstitutionTemplateLiteral(node)) &&
        node.text.includes('user-data-migration')
      ) {
        hasMigrationRef = true;
      }

      if (ts.isIdentifier(node) && node.text === 'APP_DATA_DIR') {
        usesAppDataDir = true;
      }
    });

    if (hasMigrationRef) {
      throw new Error(
        'apps/desktop/src/main/index.ts must not reference user-data-migration',
      );
    }

    if (!usesAppDataDir) {
      throw new Error('apps/desktop/src/main/index.ts must use APP_DATA_DIR');
    }
  });

  check('3-telemetry-disabled-by-default', () => {
    const telemetryPath = join(rootDir, 'packages/telemetry/src/config.ts');
    readRepoFile(rootDir, 'packages/telemetry/src/config.ts');

    runIsolatedProbe(
      telemetryPath,
      `
      import assert from 'node:assert/strict';
      const {DEFAULT_POSTHOG_KEY, resolveNodeTelemetryConfig, resolveBrowserTelemetryConfig} = await import('__MODULE_URL__');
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

    runIsolatedProbe(
      feedbackPath,
      `
      import assert from 'node:assert/strict';
      const {createFeedbackDelivery, createInterviewDelivery} = await import('__MODULE_URL__');

      const calls = [];
      const request = async url => {
        calls.push(String(url));
        return new Response(JSON.stringify({status: 'submitted'}), {
          status: 200,
          headers: {'content-type': 'application/json'},
        });
      };

      const sampleFeedback = {
        schemaVersion: 1,
        submissionId: 'sub-1',
        category: 'bug',
        feedback: 'test',
        computerName: null,
        appVersion: null,
        appRelease: null,
        platform: null,
        development: true,
        source: 'desktop',
        appModified: null,
        report: null,
        attachments: [],
        payloadHash: '0'.repeat(64),
      };

      const sampleInterview = {
        schemaVersion: 1,
        submissionId: 'sub-2',
        email: 'a@example.com',
      };

      const fbUnset = createFeedbackDelivery({}, request);
      assert.equal(fbUnset.configured, false);
      await fbUnset.submit(sampleFeedback);
      assert.equal(calls.length, 0);

      const fbDisabled = createFeedbackDelivery({WERK_FEEDBACK_URL: 'https://example.com/feedback', WERK_FEEDBACK_ENABLED: 'false'}, request);
      assert.equal(fbDisabled.configured, false);
      await fbDisabled.submit(sampleFeedback);
      assert.equal(calls.length, 0);

      const fbEnabled = createFeedbackDelivery({WERK_FEEDBACK_URL: 'https://example.com/feedback'}, request);
      assert.equal(fbEnabled.configured, true);
      await fbEnabled.submit(sampleFeedback);
      assert.deepEqual(calls, ['https://example.com/feedback']);

      calls.length = 0;

      const ivUnset = createInterviewDelivery({}, request);
      assert.equal(ivUnset.configured, false);
      await ivUnset.submit(sampleInterview);
      assert.equal(calls.length, 0);

      const ivDisabled = createInterviewDelivery({WERK_INTERVIEW_URL: 'https://example.com/interview', WERK_FEEDBACK_ENABLED: 'false'}, request);
      assert.equal(ivDisabled.configured, false);
      await ivDisabled.submit(sampleInterview);
      assert.equal(calls.length, 0);

      const ivEnabled = createInterviewDelivery({WERK_INTERVIEW_URL: 'https://example.com/interview'}, request);
      assert.equal(ivEnabled.configured, true);
      await ivEnabled.submit(sampleInterview);
      assert.deepEqual(calls, ['https://example.com/interview']);
      `,
    );
  });

  check('5-release-feed-and-cli-bin', () => {
    verifyReleaseDestinations(rootDir, mainBuilder);
  });

  check('6-protocols-boxy-werk', () => {
    if (!mainBuilder) {
      throw new Error('apps/desktop/electron-builder.yml could not be parsed');
    }

    const protocols = Array.isArray(mainBuilder.protocols)
      ? mainBuilder.protocols
      : [];

    const schemes = protocols.flatMap(p =>
      Array.isArray(p?.schemes) ? p.schemes : [],
    );

    const uniqueSchemes = new Set(schemes);

    if (
      schemes.length !== 2 ||
      uniqueSchemes.size !== 2 ||
      !uniqueSchemes.has('boxy') ||
      !uniqueSchemes.has('werk')
    ) {
      throw new Error(
        `electron-builder.yml protocols must register exactly [boxy, werk], got ${JSON.stringify(schemes)}`,
      );
    }
  });

  check('7-windows-lock-smoke-and-no-signtool', () => {
    const dataLockAst = parseTsSource(
      'packages/host/src/data-lock.ts',
      readRepoFile(rootDir, 'packages/host/src/data-lock.ts'),
    );

    const holderDecl = findVariableDeclaration(
      dataLockAst,
      'WINDOWS_HOLDER_IMAGE',
    );

    if (
      !holderDecl?.initializer ||
      !ts.isRegularExpressionLiteral(holderDecl.initializer)
    ) {
      throw new Error(
        'packages/host/src/data-lock.ts must define WINDOWS_HOLDER_IMAGE regex literal',
      );
    }

    const literal = holderDecl.initializer.text;
    const lastSlash = literal.lastIndexOf('/');
    const holderRegex = new RegExp(
      literal.slice(1, lastSlash),
      literal.slice(lastSlash + 1),
    );

    if (
      !holderRegex.test('"Boxy.exe","123"') ||
      !holderRegex.test('"boxy.exe","123"') ||
      holderRegex.test('"n8n Werk.exe","123"') ||
      holderRegex.test('"n8n werk.exe","123"')
    ) {
      throw new Error(
        'packages/host/src/data-lock.ts WINDOWS_HOLDER_IMAGE must match Boxy.exe/boxy.exe and reject n8n Werk.exe',
      );
    }

    const smokeAst = parseTsSource(
      'scripts/smoke-win.mjs',
      readRepoFile(rootDir, 'scripts/smoke-win.mjs'),
    );

    const exeDecl = findVariableDeclaration(smokeAst, 'exe');
    const uninstallerDecl = findVariableDeclaration(smokeAst, 'uninstaller');

    const isJoinInstallDir = (decl, targetExe) => {
      if (!decl?.initializer || !ts.isCallExpression(decl.initializer)) {
        return false;
      }

      const call = decl.initializer;

      return (
        ts.isIdentifier(call.expression) &&
        call.expression.text === 'join' &&
        call.arguments.length === 2 &&
        ts.isIdentifier(call.arguments[0]) &&
        call.arguments[0].text === 'installDir' &&
        ts.isStringLiteral(call.arguments[1]) &&
        call.arguments[1].text === targetExe
      );
    };

    if (!isJoinInstallDir(exeDecl, 'Boxy.exe')) {
      throw new Error(
        "scripts/smoke-win.mjs must set exe = join(installDir, 'Boxy.exe')",
      );
    }

    if (!isJoinInstallDir(uninstallerDecl, 'Uninstall Boxy.exe')) {
      throw new Error(
        "scripts/smoke-win.mjs must set uninstaller = join(installDir, 'Uninstall Boxy.exe')",
      );
    }

    let spawnsExe = false;
    let runsUninstaller = false;

    visitAst(smokeAst, node => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        if (
          node.expression.text === 'spawn' &&
          node.arguments[0] &&
          ts.isIdentifier(node.arguments[0]) &&
          node.arguments[0].text === 'exe'
        ) {
          spawnsExe = true;
        }

        if (
          node.expression.text === 'execFileSync' &&
          node.arguments[0] &&
          ts.isIdentifier(node.arguments[0]) &&
          node.arguments[0].text === 'uninstaller'
        ) {
          runsUninstaller = true;
        }
      }
    });

    if (!spawnsExe || !runsUninstaller) {
      throw new Error(
        'scripts/smoke-win.mjs must launch exe and clean up via uninstaller',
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
