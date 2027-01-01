import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  buildFallbackPaths,
  getScopeFilterArgs,
  parseArgs,
  resolvePnpm,
  resolveRipgrep,
  runBootstrap,
  runDoctor,
  VALID_SCOPES,
} from './dev-env.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

test('repository config pins Node 24.23.0 and devcontainer sizing', () => {
  const nodeVersionPath = join(REPO_ROOT, '.node-version');
  assert.ok(existsSync(nodeVersionPath), '.node-version must exist');
  assert.equal(readFileSync(nodeVersionPath, 'utf8').trim(), '24.23.0');

  const setupAction = readFileSync(
    join(REPO_ROOT, '.github/actions/setup/action.yml'),
    'utf8',
  );

  assert.match(setupAction, /node-version:\s*24\.23\.0/);

  const devcontainerPath = join(REPO_ROOT, '.devcontainer/devcontainer.json');
  assert.ok(
    existsSync(devcontainerPath),
    '.devcontainer/devcontainer.json must exist',
  );

  const devcontainer = JSON.parse(readFileSync(devcontainerPath, 'utf8'));
  assert.equal(devcontainer.image, 'docker.io/library/node:24-bookworm');
  assert.deepEqual(devcontainer.hostRequirements, {
    cpus: 4,
    memory: '8gb',
  });

  assert.equal(
    devcontainer.customizations?.infinitary?.tart?.linux,
    'ghcr.io/cirruslabs/ubuntu:24.04',
  );

  const docsPath = join(REPO_ROOT, 'docs/dev-environment.md');
  assert.ok(existsSync(docsPath), 'docs/dev-environment.md must exist');
  const docs = readFileSync(docsPath, 'utf8');
  assert.match(docs, /boat\.dev/);
  assert.match(docs, /\$0\.024/);
  assert.match(docs, /--with-os-deps/);
});

test('cold-start instructions invoke Node directly for doctor and every bootstrap scope', () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['env:doctor'], undefined);
  assert.equal(pkg.scripts['env:bootstrap'], undefined);

  const docs = readFileSync(join(REPO_ROOT, 'docs/dev-environment.md'), 'utf8');
  const quickStart = docs.split('## Quick Start')[1].split('\n## ')[0];
  const commands = [
    'node scripts/dev-env.mjs doctor',
    'node scripts/dev-env.mjs doctor --json',
    ...VALID_SCOPES.map(
      scope => `node scripts/dev-env.mjs bootstrap --scope=${scope}`,
    ),
  ];
  const examples = [...quickStart.matchAll(/```sh\n([^`]+)```/g)].flatMap(
    ([, block]) => block.trim().split('\n'),
  );
  assert.deepEqual(examples, commands);

  const help = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'scripts/dev-env.mjs'), '--help'],
    {encoding: 'utf8', cwd: REPO_ROOT},
  );
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^  node scripts\/dev-env\.mjs doctor \[/m);
  assert.match(help.stdout, /^  node scripts\/dev-env\.mjs bootstrap \[/m);
});

test('parseArgs parses doctor and bootstrap flags and rejects invalid inputs', () => {
  assert.deepEqual(parseArgs(['doctor']), {
    command: 'doctor',
    json: false,
    scope: 'full',
    withOsDeps: false,
    help: false,
    root: undefined,
  });

  assert.deepEqual(
    parseArgs(['bootstrap', '--scope=cli', '--with-os-deps', '--json']),
    {
      command: 'bootstrap',
      json: true,
      scope: 'cli',
      withOsDeps: true,
      help: false,
      root: undefined,
    },
  );

  assert.deepEqual(parseArgs(['bootstrap', '--scope', 'sandbox']), {
    command: 'bootstrap',
    json: false,
    scope: 'sandbox',
    withOsDeps: false,
    help: false,
    root: undefined,
  });

  assert.throws(() => parseArgs(['unknown']), /unknown command/i);
  assert.throws(() => parseArgs(['bootstrap', '--scope=invalid']), /scope/i);
  assert.throws(() => parseArgs(['doctor', '--bogus']), /unknown option/i);
});

test('getScopeFilterArgs maps all six scopes to pnpm filters', () => {
  assert.deepEqual(VALID_SCOPES, [
    'cli',
    'core',
    'host',
    'sandbox',
    'desktop',
    'full',
  ]);

  assert.deepEqual(getScopeFilterArgs('cli'), [
    '--filter',
    '@n8n-werk/cli...',
    '--filter',
    '.',
  ]);

  assert.deepEqual(getScopeFilterArgs('core'), [
    '--filter',
    '@n8n-werk/core...',
    '--filter',
    '.',
  ]);

  assert.deepEqual(getScopeFilterArgs('host'), [
    '--filter',
    '@n8n-werk/host...',
    '--filter',
    '.',
  ]);

  assert.deepEqual(getScopeFilterArgs('sandbox'), [
    '--filter',
    '@n8n-werk/sandbox...',
    '--filter',
    '.',
  ]);

  assert.deepEqual(getScopeFilterArgs('desktop'), [
    '--filter',
    '@n8n-werk/desktop...',
    '--filter',
    '.',
  ]);

  assert.deepEqual(getScopeFilterArgs('full'), []);
  assert.throws(() => getScopeFilterArgs('other'), /invalid scope/i);
});

test('buildFallbackPaths adds Homebrew and Nix paths for non-login macOS shells', () => {
  const dirs = buildFallbackPaths('darwin', {
    PATH: '/usr/bin:/bin',
    HOME: '/Users/dev',
    USER: 'dev',
  });

  assert.equal(dirs[0], '/usr/bin');
  assert.ok(dirs.includes('/opt/homebrew/bin'));
  assert.ok(dirs.includes('/Users/dev/.nix-profile/bin'));
  assert.ok(dirs.includes('/run/current-system/sw/bin'));
});

test('resolvePnpm falls back to Homebrew and Corepack when pnpm is not on PATH', () => {
  const homebrewRes = resolvePnpm({
    platform: 'darwin',
    env: {PATH: '/usr/bin:/bin', HOME: '/Users/dev'},
    isExecutable: p => p === '/opt/homebrew/bin/pnpm',
    runCommand: (cmd, args) => {
      assert.equal(cmd, '/opt/homebrew/bin/pnpm');
      assert.deepEqual(args, ['--version']);

      return {status: 0, stdout: '12.4.2\n', stderr: ''};
    },
  });

  assert.equal(homebrewRes.status, 'ready');
  assert.equal(homebrewRes.source, 'homebrew');
  assert.equal(homebrewRes.command, '/opt/homebrew/bin/pnpm');
  assert.equal(homebrewRes.version, '12.4.2');

  const corepackRes = resolvePnpm({
    platform: 'linux',
    env: {PATH: '/usr/local/bin:/usr/bin', HOME: '/home/dev'},
    isExecutable: p => p === '/usr/local/bin/corepack',
    runCommand: (cmd, args) => {
      assert.equal(cmd, '/usr/local/bin/corepack');
      assert.deepEqual(args, ['pnpm', '--version']);

      return {status: 0, stdout: '12.4.2\n', stderr: ''};
    },
  });

  assert.equal(corepackRes.status, 'ready');
  assert.equal(corepackRes.source, 'corepack');
  assert.deepEqual(corepackRes.argsPrefix, ['pnpm']);
  assert.equal(corepackRes.version, '12.4.2');

  const missingRes = resolvePnpm({
    platform: 'linux',
    env: {PATH: '/usr/bin'},
    isExecutable: () => false,
    runCommand: () => ({status: 1, stdout: '', stderr: 'not found'}),
  });

  assert.equal(missingRes.status, 'missing');
  assert.equal(missingRes.source, 'missing');
});

test('resolveRipgrep detects bundled @vscode/ripgrep when rg is absent from PATH', () => {
  const res = resolveRipgrep({
    repoRoot: '/repo',
    platform: 'linux',
    env: {PATH: '/usr/bin:/bin'},
    isExecutable: () => false,
    resolveBundledRgPath: () =>
      '/repo/packages/host/node_modules/@vscode/ripgrep/bin/rg',
  });

  assert.equal(res.status, 'ready');
  assert.equal(res.source, 'bundled');
  assert.equal(res.dir, '/repo/packages/host/node_modules/@vscode/ripgrep/bin');
  assert.equal(res.needsPathExport, true);
});

test('runDoctor reports platform-accurate capabilities on macOS and Linux', () => {
  const macReport = runDoctor({
    repoRoot: REPO_ROOT,
    platform: 'darwin',
    arch: 'arm64',
    nodeVersion: '26.13.1',
    cpus: 12,
    totalMemBytes: 24 * 1024 ** 3,
    env: {PATH: '/usr/bin:/bin', HOME: '/Users/dev'},
    isExecutable: p =>
      p === '/opt/homebrew/bin/pnpm' ||
      p === '/usr/bin/sandbox-exec' ||
      p === '/opt/homebrew/bin/rg',
    runCommand: (cmd, args) => {
      if (cmd === '/opt/homebrew/bin/pnpm' && args[0] === '--version') {
        return {status: 0, stdout: '12.4.2\n', stderr: ''};
      }

      if (cmd === 'locale' && args[0] === '-a') {
        return {status: 0, stdout: 'C\npt_BR.UTF-8\n', stderr: ''};
      }

      return {status: 1, stdout: '', stderr: ''};
    },
  });

  assert.equal(macReport.ok, true);
  assert.equal(macReport.node.status, 'warn');
  assert.equal(macReport.node.pinned, '24.23.0');
  assert.equal(macReport.capabilities.seatbelt.status, 'ready');
  assert.equal(macReport.capabilities.bubblewrap.status, 'unsupported');
  assert.equal(macReport.capabilities.xvfb.status, 'unsupported');
  assert.equal(macReport.capabilities.ptBrLocale.status, 'ready');
  assert.equal(macReport.capabilities.werkctl.status, 'ready');

  const linuxReport = runDoctor({
    repoRoot: REPO_ROOT,
    platform: 'linux',
    arch: 'x64',
    nodeVersion: '24.23.0',
    cpus: 4,
    totalMemBytes: 8 * 1024 ** 3,
    env: {PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root'},
    isExecutable: p => p === '/usr/local/bin/pnpm' || p === '/usr/bin/bwrap',
    resolveBundledRgPath: () => null,
    runCommand: (cmd, args) => {
      if (cmd === '/usr/local/bin/pnpm' && args[0] === '--version') {
        return {status: 0, stdout: '12.4.2\n', stderr: ''};
      }

      if (cmd === 'locale' && args[0] === '-a') {
        return {status: 0, stdout: 'C\nC.utf8\nPOSIX\n', stderr: ''};
      }

      return {status: 1, stdout: '', stderr: ''};
    },
  });

  assert.equal(linuxReport.ok, true);
  assert.equal(linuxReport.node.status, 'ready');
  assert.equal(linuxReport.capabilities.seatbelt.status, 'unsupported');
  assert.equal(linuxReport.capabilities.bubblewrap.status, 'ready');
  assert.equal(linuxReport.capabilities.ptBrLocale.status, 'missing');
  assert.equal(linuxReport.capabilities.xvfb.status, 'missing');
  assert.equal(linuxReport.capabilities.werkctl.status, 'unsupported');
});

test('runBootstrap tries offline frozen-lockfile first and falls back to online install', () => {
  const calls = [];
  const res = runBootstrap({
    repoRoot: REPO_ROOT,
    scope: 'cli',
    withOsDeps: false,
    platform: 'linux',
    arch: 'x64',
    nodeVersion: '24.23.0',
    cpus: 4,
    totalMemBytes: 8 * 1024 ** 3,
    env: {PATH: '/usr/local/bin:/usr/bin:/bin'},
    isExecutable: p => p === '/usr/local/bin/pnpm',
    resolveBundledRgPath: () =>
      '/repo/packages/host/node_modules/@vscode/ripgrep/bin/rg',
    runCommand: (cmd, args) => {
      calls.push([cmd, ...args]);

      if (args[0] === '--version') {
        return {status: 0, stdout: '12.4.2\n', stderr: ''};
      }

      if (args.includes('--offline')) {
        return {status: 1, stdout: '', stderr: 'ERR_PNPM_NO_OFFLINE_META'};
      }

      if (args[0] === 'install') {
        return {status: 0, stdout: 'Done\n', stderr: ''};
      }

      if (cmd === 'locale') {
        return {status: 0, stdout: 'C\n', stderr: ''};
      }

      return {status: 0, stdout: '', stderr: ''};
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.install.mode, 'online-fallback');
  assert.ok(
    calls.some(
      c =>
        c[0] === '/usr/local/bin/pnpm' &&
        c.includes('--offline') &&
        c.includes('@n8n-werk/cli...'),
    ),
    'expected offline-first scoped install attempt',
  );

  assert.ok(
    calls.some(
      c =>
        c[0] === '/usr/local/bin/pnpm' &&
        c[1] === 'install' &&
        !c.includes('--offline') &&
        c.includes('@n8n-werk/cli...'),
    ),
    'expected online fallback scoped install attempt',
  );

  assert.equal(
    calls.some(c => c[0] === 'sudo' || c[0] === 'apt-get'),
    false,
    'default bootstrap must stay unprivileged without --with-os-deps',
  );

  assert.equal(res.osDeps.action, 'detect-only');
  assert.deepEqual(res.osDeps.missing, ['bubblewrap', 'locales', 'xvfb']);
  assert.equal(
    res.ripgrep.dir,
    '/repo/packages/host/node_modules/@vscode/ripgrep/bin',
  );
});

test('runBootstrap installs missing Linux OS deps only when --with-os-deps is passed', () => {
  const calls = [];
  const res = runBootstrap({
    repoRoot: REPO_ROOT,
    scope: 'sandbox',
    withOsDeps: true,
    platform: 'linux',
    arch: 'x64',
    nodeVersion: '24.23.0',
    cpus: 4,
    totalMemBytes: 8 * 1024 ** 3,
    uid: 1000,
    env: {PATH: '/usr/local/bin:/usr/bin:/bin'},
    isExecutable: p =>
      p === '/usr/local/bin/pnpm' ||
      p === '/usr/bin/apt-get' ||
      p === '/usr/bin/sudo',
    resolveBundledRgPath: () => null,
    runCommand: (cmd, args) => {
      calls.push([cmd, ...args]);

      if (args[0] === '--version') {
        return {status: 0, stdout: '12.4.2\n', stderr: ''};
      }

      if (cmd === 'locale') {
        return {status: 0, stdout: 'C\n', stderr: ''};
      }

      return {status: 0, stdout: '', stderr: ''};
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.install.mode, 'offline');
  assert.equal(res.osDeps.action, 'installed');
  assert.ok(
    calls.some(c => c[0] === 'sudo' && c[1] === 'apt-get' && c[2] === 'update'),
  );

  assert.ok(
    calls.some(
      c =>
        c[0] === 'sudo' &&
        c[1] === 'apt-get' &&
        c[2] === 'install' &&
        c.includes('bubblewrap') &&
        c.includes('locales') &&
        c.includes('xvfb'),
    ),
  );

  assert.ok(
    calls.some(
      c => c[0] === 'sudo' && c[1] === 'locale-gen' && c[2] === 'pt_BR.UTF-8',
    ),
  );
});

test('CLI doctor --json finishes in under 1 second with valid JSON', () => {
  const started = Date.now();
  const result = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'scripts/dev-env.mjs'), 'doctor', '--json'],
    {encoding: 'utf8', cwd: REPO_ROOT},
  );

  const elapsedMs = Date.now() - started;

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(
    elapsedMs < 1000,
    `expected doctor --json in <1000ms, took ${elapsedMs}ms`,
  );

  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.node.pinned, '24.23.0');
  assert.equal(parsed.pnpm.pinned, '12.4.2');
  assert.ok(parsed.memory.totalGiB > 0);
  assert.ok('ripgrep' in parsed);
  assert.ok('seatbelt' in parsed.capabilities);
  assert.ok('bubblewrap' in parsed.capabilities);
  assert.ok('ptBrLocale' in parsed.capabilities);
  assert.ok('xvfb' in parsed.capabilities);
  assert.ok('werkctl' in parsed.capabilities);
});
