#!/usr/bin/env node
// Zero-dependency development environment doctor and scoped bootstrap CLI for Boxy.
// Usage:
//   node scripts/dev-env.mjs doctor [--json] [--root <dir>]
//   node scripts/dev-env.mjs bootstrap [--scope=cli|core|host|sandbox|desktop|full] [--with-os-deps] [--json] [--root <dir>]
import {spawnSync} from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readFileSync,
} from 'node:fs';
import {createRequire} from 'node:module';
import {cpus as osCpus, totalmem} from 'node:os';
import {delimiter, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const DEFAULT_REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MIN_NODE_MAJOR = 20;
const MIN_MEMORY_GIB = 7.5;

const SCOPE_FILTERS = Object.freeze({
  cli: ['@n8n-werk/cli'],
  core: ['@n8n-werk/core'],
  host: ['@n8n-werk/host'],
  sandbox: ['@n8n-werk/sandbox'],
  desktop: ['@n8n-werk/desktop'],
  full: [],
});

export const VALID_SCOPES = Object.freeze(Object.keys(SCOPE_FILTERS));

const BUNDLED_RIPGREP_CANDIDATES = Object.freeze([
  'packages/host/package.json',
  'apps/cli/package.json',
  'apps/desktop/package.json',
  'package.json',
]);

function defaultIsExecutable(filePath, platform = process.platform) {
  try {
    accessSync(
      filePath,
      platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK,
    );

    return true;
  } catch {
    return false;
  }
}

function defaultRunCommand(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    encoding: 'utf8',
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: options.inherit ? 'inherit' : 'pipe',
  });

  if (result.error) {
    return {
      status: 1,
      stdout: '',
      stderr: result.error.message,
      error: result.error,
    };
  }

  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function defaultResolveBundledRgPath(repoRoot) {
  for (const relManifest of BUNDLED_RIPGREP_CANDIDATES) {
    const manifestPath = join(repoRoot, relManifest);

    if (!existsSync(manifestPath)) continue;

    try {
      const req = createRequire(manifestPath);
      const pkg = req('@vscode/ripgrep');

      if (pkg?.rgPath && existsSync(pkg.rgPath)) {
        return pkg.rgPath;
      }
    } catch {
      // Try next workspace candidate.
    }
  }

  return null;
}

export function getScopeFilterArgs(scope) {
  if (!Object.hasOwn(SCOPE_FILTERS, scope)) {
    throw new Error(
      `Invalid scope "${scope}": expected one of ${VALID_SCOPES.join(', ')}`,
    );
  }

  const packages = SCOPE_FILTERS[scope];

  if (packages.length === 0) {
    return [];
  }

  const args = [];

  for (const pkg of packages) {
    args.push('--filter', `${pkg}...`);
  }

  args.push('--filter', '.');

  return args;
}

export function parseArgs(argv) {
  const opts = {
    command: undefined,
    json: false,
    scope: 'full',
    withOsDeps: false,
    help: false,
    root: undefined,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }

    if (arg === '--json') {
      opts.json = true;
      continue;
    }

    if (arg === '--with-os-deps') {
      opts.withOsDeps = true;
      continue;
    }

    if (arg === '--scope') {
      opts.scope = argv[++i] ?? '';
      continue;
    }

    if (arg.startsWith('--scope=')) {
      opts.scope = arg.slice('--scope='.length);
      continue;
    }

    if (arg === '--root') {
      opts.root = argv[++i];
      continue;
    }

    if (arg.startsWith('--root=')) {
      opts.root = arg.slice('--root='.length);
      continue;
    }

    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }

    if (!opts.command) {
      if (arg !== 'doctor' && arg !== 'bootstrap') {
        throw new Error(
          `Unknown command "${arg}": expected "doctor" or "bootstrap"`,
        );
      }

      opts.command = arg;
      continue;
    }

    throw new Error(`Unexpected positional argument: ${arg}`);
  }

  if (!opts.help && !opts.command) {
    opts.command = 'doctor';
  }

  if (!VALID_SCOPES.includes(opts.scope)) {
    throw new Error(
      `Invalid --scope "${opts.scope}": expected one of ${VALID_SCOPES.join(', ')}`,
    );
  }

  return opts;
}

export function buildFallbackPaths(
  platform = process.platform,
  env = process.env,
) {
  const sep = platform === 'win32' ? ';' : ':';
  const rawPath = env.PATH ?? env.Path ?? '';
  const home = env.HOME ?? env.USERPROFILE ?? '';
  const user = env.USER ?? '';

  const base = rawPath.split(sep).filter(Boolean);
  const extras = [];

  if (platform === 'darwin') {
    extras.push('/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin');

    if (home) {
      extras.push(
        `${home}/.nix-profile/bin`,
        `${home}/.local/bin`,
        `${home}/.local/share/pnpm`,
        `${home}/Library/pnpm`,
      );
    }

    if (user) {
      extras.push(`/etc/profiles/per-user/${user}/bin`);
    }

    extras.push(
      '/run/current-system/sw/bin',
      '/nix/var/nix/profiles/default/bin',
    );
  } else if (platform === 'linux') {
    extras.push('/usr/local/bin', '/usr/bin', '/bin');

    if (home) {
      extras.push(
        `${home}/.local/bin`,
        `${home}/.local/share/pnpm`,
        `${home}/.nix-profile/bin`,
      );
    }

    extras.push('/nix/var/nix/profiles/default/bin');
  } else if (platform === 'win32') {
    if (env.LOCALAPPDATA) {
      extras.push(`${env.LOCALAPPDATA}\\pnpm`);
    }

    if (env.APPDATA) {
      extras.push(`${env.APPDATA}\\npm`);
    }

    if (env.ProgramFiles) {
      extras.push(`${env.ProgramFiles}\\nodejs`);
    }
  }

  const seen = new Set();
  const merged = [];

  for (const dir of [...base, ...extras]) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    merged.push(dir);
  }

  return merged;
}

function classifyBinSource(binPath, basePathDirs) {
  const dir = dirname(binPath);

  if (basePathDirs.includes(dir)) return 'path';
  if (dir.startsWith('/opt/homebrew')) return 'homebrew';

  if (dir.includes('nix') || dir.startsWith('/run/current-system')) {
    return 'nix';
  }

  return 'fallback';
}

function candidateNames(name, platform) {
  if (platform !== 'win32') return [name];

  return [`${name}.cmd`, `${name}.exe`, `${name}.bat`, name];
}

export function findExecutable(
  name,
  {
    platform = process.platform,
    pathDirs,
    isExecutable = defaultIsExecutable,
  } = {},
) {
  const dirs = pathDirs ?? buildFallbackPaths(platform);
  const names = candidateNames(name, platform);

  for (const dir of dirs) {
    for (const candidate of names) {
      const fullPath =
        platform === 'win32' ? `${dir}\\${candidate}` : `${dir}/${candidate}`;

      if (isExecutable(fullPath, platform)) {
        return fullPath;
      }
    }
  }

  return null;
}

export function resolvePnpm({
  platform = process.platform,
  env = process.env,
  isExecutable = defaultIsExecutable,
  runCommand = defaultRunCommand,
  pinnedVersion = null,
} = {}) {
  const sep = platform === 'win32' ? ';' : ':';
  const basePathDirs = (env.PATH ?? env.Path ?? '').split(sep).filter(Boolean);
  const allDirs = buildFallbackPaths(platform, env);

  const pnpmBin = findExecutable('pnpm', {
    platform,
    pathDirs: allDirs,
    isExecutable,
  });

  if (pnpmBin) {
    const probe = runCommand(pnpmBin, ['--version'], {env});
    const version = probe.status === 0 ? probe.stdout.trim() : null;
    const source = classifyBinSource(pnpmBin, basePathDirs);

    return {
      status:
        pinnedVersion && version && version !== pinnedVersion
          ? 'warn'
          : 'ready',
      source,
      command: pnpmBin,
      argsPrefix: [],
      version,
      pinned: pinnedVersion,
    };
  }

  const corepackBin = findExecutable('corepack', {
    platform,
    pathDirs: allDirs,
    isExecutable,
  });

  if (corepackBin) {
    const probe = runCommand(corepackBin, ['pnpm', '--version'], {env});
    const version = probe.status === 0 ? probe.stdout.trim() : null;

    if (probe.status === 0) {
      return {
        status:
          pinnedVersion && version && version !== pinnedVersion
            ? 'warn'
            : 'ready',
        source: 'corepack',
        command: corepackBin,
        argsPrefix: ['pnpm'],
        version,
        pinned: pinnedVersion,
      };
    }
  }

  return {
    status: 'missing',
    source: 'missing',
    command: null,
    argsPrefix: [],
    version: null,
    pinned: pinnedVersion,
  };
}

export function resolveRipgrep({
  repoRoot = DEFAULT_REPO_ROOT,
  platform = process.platform,
  env = process.env,
  isExecutable = defaultIsExecutable,
  resolveBundledRgPath = defaultResolveBundledRgPath,
} = {}) {
  const sep = platform === 'win32' ? ';' : ':';
  const basePathDirs = (env.PATH ?? env.Path ?? '').split(sep).filter(Boolean);
  const allDirs = buildFallbackPaths(platform, env);

  const pathRg = findExecutable('rg', {
    platform,
    pathDirs: allDirs,
    isExecutable,
  });

  if (pathRg) {
    const dir = dirname(pathRg);
    const onCallerPath = basePathDirs.includes(dir);

    return {
      status: 'ready',
      source: onCallerPath ? 'path' : classifyBinSource(pathRg, basePathDirs),
      path: pathRg,
      dir,
      needsPathExport: !onCallerPath,
    };
  }

  const bundledRg = resolveBundledRgPath(repoRoot);

  if (bundledRg) {
    const dir = dirname(bundledRg);

    return {
      status: 'ready',
      source: 'bundled',
      path: bundledRg,
      dir,
      needsPathExport: !basePathDirs.includes(dir),
    };
  }

  return {
    status: 'missing',
    source: 'missing',
    path: null,
    dir: null,
    needsPathExport: false,
  };
}

function readPinnedVersions(repoRoot) {
  let nodePinned = null;
  const nodeVersionFile = join(repoRoot, '.node-version');

  if (existsSync(nodeVersionFile)) {
    nodePinned = readFileSync(nodeVersionFile, 'utf8').trim() || null;
  }

  let pnpmPinned = null;
  const pkgPath = join(repoRoot, 'package.json');

  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      const match = /^pnpm@(.+)$/.exec(pkg.packageManager ?? '');

      if (match) pnpmPinned = match[1];
    } catch {
      // Ignore malformed package.json here.
    }
  }

  let devcontainer = null;
  const devcontainerPath = join(repoRoot, '.devcontainer/devcontainer.json');

  if (existsSync(devcontainerPath)) {
    try {
      const parsed = JSON.parse(readFileSync(devcontainerPath, 'utf8'));
      devcontainer = {
        image: parsed.image ?? null,
        cpus: parsed.hostRequirements?.cpus ?? null,
        memory: parsed.hostRequirements?.memory ?? null,
        tartLinux: parsed.customizations?.infinitary?.tart?.linux ?? null,
      };
    } catch {
      devcontainer = {invalid: true};
    }
  }

  return {nodePinned, pnpmPinned, devcontainer};
}

function evaluateNode(nodeVersion, pinned) {
  const major = Number(nodeVersion.split('.')[0]);

  if (!Number.isFinite(major) || major < MIN_NODE_MAJOR) {
    return {
      status: 'error',
      current: nodeVersion,
      pinned,
      detail: `Node >= ${MIN_NODE_MAJOR} required (found ${nodeVersion})`,
    };
  }

  if (pinned && nodeVersion !== pinned) {
    return {
      status: 'warn',
      current: nodeVersion,
      pinned,
      detail: `Running Node ${nodeVersion}; CI pins ${pinned}`,
    };
  }

  return {
    status: 'ready',
    current: nodeVersion,
    pinned,
    detail: `Matches pinned Node ${nodeVersion}`,
  };
}

function detectLocalePtBr(platform, runCommand, env) {
  if (platform === 'win32') {
    return {status: 'unsupported', detail: 'POSIX locales not used on Windows'};
  }

  const res = runCommand('locale', ['-a'], {env});

  if (res.status !== 0) {
    return {status: 'missing', detail: 'locale -a unavailable'};
  }

  const hasPtBr = /^pt_BR\.utf-?8$/im.test(res.stdout);

  if (hasPtBr) {
    return {status: 'ready', detail: 'pt_BR.UTF-8 locale available'};
  }

  return {
    status: 'missing',
    detail:
      platform === 'linux'
        ? 'pt_BR.UTF-8 missing (optional; install with --with-os-deps)'
        : 'pt_BR.UTF-8 missing',
  };
}

function detectSeatbelt(platform, isExecutable) {
  if (platform !== 'darwin') {
    return {status: 'unsupported', detail: 'macOS-only sandbox'};
  }

  if (isExecutable('/usr/bin/sandbox-exec', platform)) {
    return {status: 'ready', detail: '/usr/bin/sandbox-exec available'};
  }

  return {status: 'missing', detail: '/usr/bin/sandbox-exec not found'};
}

function detectLinuxBinary(name, missingDetail, unsupportedDetail, ctx) {
  if (ctx.platform !== 'linux') {
    return {status: 'unsupported', detail: unsupportedDetail};
  }

  const binPath = findExecutable(name, {
    platform: ctx.platform,
    pathDirs: ctx.pathDirs,
    isExecutable: ctx.isExecutable,
  });

  if (binPath) {
    return {status: 'ready', path: binPath, detail: `${binPath} available`};
  }

  return {status: 'missing', detail: missingDetail};
}

function detectCapabilities({
  repoRoot,
  platform,
  env,
  pathDirs,
  isExecutable,
  runCommand,
}) {
  const ctx = {platform, pathDirs, isExecutable};
  const seatbelt = detectSeatbelt(platform, isExecutable);

  const bubblewrap = detectLinuxBinary(
    'bwrap',
    'bwrap missing (install with --with-os-deps)',
    'Linux-only sandbox',
    ctx,
  );

  const ptBrLocale = detectLocalePtBr(platform, runCommand, env);

  const xvfb = detectLinuxBinary(
    'xvfb-run',
    'xvfb-run missing (install with --with-os-deps)',
    'Linux-only headless X server',
    ctx,
  );

  const werkctlPath = join(repoRoot, '.agents/skills/verify-werk/werkctl.mjs');
  const hasWerkctl = existsSync(werkctlPath);

  let werkctl;

  if (!hasWerkctl) {
    werkctl = {status: 'missing', detail: 'verify-werk/werkctl.mjs not found'};
  } else if (platform === 'darwin') {
    werkctl = {status: 'ready', detail: 'Native macOS desktop driver ready'};
  } else if (platform === 'linux') {
    const hasDisplay = Boolean(env.DISPLAY || xvfb.path);

    werkctl = hasDisplay
      ? {status: 'ready', detail: 'Linux desktop driver ready with display'}
      : {
          status: 'unsupported',
          detail: 'No DISPLAY or xvfb-run; run live UI checks on macOS',
        };
  } else {
    werkctl = {
      status: 'unsupported',
      detail: 'verify-werk desktop driver targets macOS/Linux',
    };
  }

  return {seatbelt, bubblewrap, ptBrLocale, xvfb, werkctl};
}

export function runDoctor(options = {}) {
  const startedAt = Date.now();
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const cpuCount = options.cpus ?? osCpus().length;
  const memBytes = options.totalMemBytes ?? totalmem();
  const env = options.env ?? process.env;
  const isExecutable = options.isExecutable ?? defaultIsExecutable;
  const runCommand = options.runCommand ?? defaultRunCommand;
  const resolveBundledRgPath =
    options.resolveBundledRgPath ?? defaultResolveBundledRgPath;

  const {nodePinned, pnpmPinned, devcontainer} = readPinnedVersions(repoRoot);
  const pathDirs = buildFallbackPaths(platform, env);

  const node = evaluateNode(nodeVersion, nodePinned);
  const pnpm = resolvePnpm({
    platform,
    env,
    isExecutable,
    runCommand,
    pinnedVersion: pnpmPinned,
  });

  const ripgrep = resolveRipgrep({
    repoRoot,
    platform,
    env,
    isExecutable,
    resolveBundledRgPath,
  });

  const capabilities = detectCapabilities({
    repoRoot,
    platform,
    env,
    pathDirs,
    isExecutable,
    runCommand,
  });

  const totalGiB = Number((memBytes / 1024 ** 3).toFixed(2));
  const memory = {
    totalGiB,
    adequateForFullBuild: totalGiB >= MIN_MEMORY_GIB,
    status: totalGiB >= MIN_MEMORY_GIB ? 'ready' : 'warn',
    detail:
      totalGiB >= MIN_MEMORY_GIB
        ? `${totalGiB} GiB RAM available`
        : `${totalGiB} GiB RAM (< 8 GiB recommended for 5 GiB tsc/Vite heaps)`,
  };

  const ok = node.status !== 'error' && pnpm.status !== 'missing';

  return {
    ok,
    elapsedMs: Date.now() - startedAt,
    platform,
    arch,
    cpus: cpuCount,
    memory,
    node,
    pnpm,
    ripgrep,
    devcontainer,
    capabilities,
  };
}

function handleLinuxOsDeps({
  platform,
  withOsDeps,
  capabilities,
  uid,
  pathDirs,
  isExecutable,
  runCommand,
  env,
  inherit,
}) {
  if (platform !== 'linux') {
    return {
      action: 'skipped',
      missing: [],
      detail: 'Linux OS packages are only applicable on Linux',
    };
  }

  const missing = [];

  if (capabilities.bubblewrap.status === 'missing') missing.push('bubblewrap');
  if (capabilities.ptBrLocale.status === 'missing') missing.push('locales');
  if (capabilities.xvfb.status === 'missing') missing.push('xvfb');

  if (missing.length === 0) {
    return {
      action: 'already-present',
      missing: [],
      detail: 'All optional Linux packages are already present',
    };
  }

  if (!withOsDeps) {
    return {
      action: 'detect-only',
      missing,
      detail: `Missing optional Linux packages (${missing.join(', ')}); pass --with-os-deps to install`,
    };
  }

  const aptGet = findExecutable('apt-get', {platform, pathDirs, isExecutable});

  if (!aptGet) {
    return {
      action: 'skipped',
      missing,
      detail: 'apt-get not found; install missing Linux packages manually',
    };
  }

  const needsSudo = uid !== 0;
  const sudoBin = needsSudo
    ? findExecutable('sudo', {platform, pathDirs, isExecutable})
    : null;

  if (needsSudo && !sudoBin) {
    return {
      action: 'failed',
      missing,
      detail: 'Non-root user without sudo; cannot run apt-get',
    };
  }

  const execPkg = (bin, args) =>
    needsSudo
      ? runCommand('sudo', [bin, ...args], {env, inherit})
      : runCommand(bin, args, {env, inherit});

  const updateRes = execPkg('apt-get', ['update']);

  if (updateRes.status !== 0) {
    return {
      action: 'failed',
      missing,
      detail: `apt-get update failed: ${(updateRes.stderr || updateRes.stdout).trim()}`,
    };
  }

  const installRes = execPkg('apt-get', ['install', '-y', ...missing]);

  if (installRes.status !== 0) {
    return {
      action: 'failed',
      missing,
      detail: `apt-get install failed: ${(installRes.stderr || installRes.stdout).trim()}`,
    };
  }

  if (missing.includes('locales')) {
    const localeRes = execPkg('locale-gen', ['pt_BR.UTF-8']);

    if (localeRes.status !== 0) {
      return {
        action: 'failed',
        missing,
        detail: `locale-gen pt_BR.UTF-8 failed: ${(localeRes.stderr || localeRes.stdout).trim()}`,
      };
    }
  }

  return {
    action: 'installed',
    missing: [],
    installed: missing,
    detail: `Installed optional Linux packages: ${missing.join(', ')}`,
  };
}

export function runBootstrap(options = {}) {
  const startedAt = Date.now();
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const scope = options.scope ?? 'full';
  const withOsDeps = Boolean(options.withOsDeps);
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const isExecutable = options.isExecutable ?? defaultIsExecutable;
  const runCommand = options.runCommand ?? defaultRunCommand;
  const resolveBundledRgPath =
    options.resolveBundledRgPath ?? defaultResolveBundledRgPath;

  const inherit = Boolean(options.inherit);
  const uid =
    options.uid ??
    (typeof process.getuid === 'function' ? process.getuid() : 0);

  const filterArgs = getScopeFilterArgs(scope);
  const pathDirs = buildFallbackPaths(platform, env);
  const augmentedEnv = {
    ...env,
    PATH: pathDirs.join(platform === 'win32' ? ';' : delimiter),
  };

  const preDoctor = runDoctor({
    ...options,
    repoRoot,
    platform,
    env,
    isExecutable,
    runCommand,
    resolveBundledRgPath,
  });

  if (preDoctor.pnpm.status === 'missing') {
    return {
      ok: false,
      scope,
      elapsedMs: Date.now() - startedAt,
      install: {
        mode: 'failed',
        detail:
          'pnpm not found in PATH, Homebrew, Nix, or Corepack. Install pnpm@12.4.2 first.',
      },
      ripgrep: preDoctor.ripgrep,
      osDeps: {action: 'skipped', missing: [], detail: 'Skipped after failure'},
      doctor: preDoctor,
    };
  }

  const baseInstallArgs = [
    ...preDoctor.pnpm.argsPrefix,
    'install',
    '--frozen-lockfile',
  ];

  const offlineArgs = [...baseInstallArgs, '--offline', ...filterArgs];
  const offlineRes = runCommand(preDoctor.pnpm.command, offlineArgs, {
    cwd: repoRoot,
    env: augmentedEnv,
    inherit,
  });

  let installMode = 'offline';
  let installOk = offlineRes.status === 0;
  let installDetail = 'Frozen-lockfile offline install succeeded';

  if (!installOk) {
    const onlineArgs = [...baseInstallArgs, ...filterArgs];
    const onlineRes = runCommand(preDoctor.pnpm.command, onlineArgs, {
      cwd: repoRoot,
      env: augmentedEnv,
      inherit,
    });

    if (onlineRes.status === 0) {
      installMode = 'online-fallback';
      installOk = true;
      installDetail =
        'Offline install missed cache; online frozen-lockfile fallback succeeded';
    } else {
      installMode = 'failed';
      installDetail =
        (onlineRes.stderr || onlineRes.stdout).trim() ||
        'pnpm install --frozen-lockfile failed';
    }
  }

  const osDeps = installOk
    ? handleLinuxOsDeps({
        platform,
        withOsDeps,
        capabilities: preDoctor.capabilities,
        uid,
        pathDirs,
        isExecutable,
        runCommand,
        env: augmentedEnv,
        inherit,
      })
    : {action: 'skipped', missing: [], detail: 'Skipped after install failure'};

  const ripgrep = resolveRipgrep({
    repoRoot,
    platform,
    env,
    isExecutable,
    resolveBundledRgPath,
  });

  let exportHint = null;

  if (ripgrep.needsPathExport && ripgrep.dir) {
    exportHint =
      platform === 'win32'
        ? `$env:PATH = "${ripgrep.dir};$env:PATH"`
        : `export PATH="${ripgrep.dir}:$PATH"`;
  }

  const ok = installOk && osDeps.action !== 'failed';

  return {
    ok,
    scope,
    elapsedMs: Date.now() - startedAt,
    install: {
      mode: installMode,
      command: preDoctor.pnpm.command,
      source: preDoctor.pnpm.source,
      detail: installDetail,
    },
    ripgrep: {
      ...ripgrep,
      exportHint,
    },
    osDeps,
  };
}

function formatDoctorText(report) {
  const lines = [
    `Boxy dev-env doctor (${report.platform}/${report.arch}, ${report.cpus} vCPU, ${report.memory.totalGiB} GiB RAM) [${report.elapsedMs}ms]`,
    `  node:        ${report.node.status.padEnd(11)} ${report.node.detail}`,
    `  pnpm:        ${report.pnpm.status.padEnd(11)} ${report.pnpm.version ?? 'missing'} (${report.pnpm.source}, pinned ${report.pnpm.pinned ?? 'none'})`,
    `  ripgrep:     ${report.ripgrep.status.padEnd(11)} ${report.ripgrep.path ?? 'not found'} (${report.ripgrep.source})`,
    `  memory:      ${report.memory.status.padEnd(11)} ${report.memory.detail}`,
    `  seatbelt:    ${report.capabilities.seatbelt.status.padEnd(11)} ${report.capabilities.seatbelt.detail}`,
    `  bubblewrap:  ${report.capabilities.bubblewrap.status.padEnd(11)} ${report.capabilities.bubblewrap.detail}`,
    `  pt_BR.UTF-8: ${report.capabilities.ptBrLocale.status.padEnd(11)} ${report.capabilities.ptBrLocale.detail}`,
    `  xvfb:        ${report.capabilities.xvfb.status.padEnd(11)} ${report.capabilities.xvfb.detail}`,
    `  werkctl:     ${report.capabilities.werkctl.status.padEnd(11)} ${report.capabilities.werkctl.detail}`,
  ];

  if (report.ripgrep.needsPathExport && report.ripgrep.dir) {
    lines.push(
      `  hint:       export PATH="${report.ripgrep.dir}:$PATH" to expose bundled rg`,
    );
  }

  return `${lines.join('\n')}\n`;
}

function formatBootstrapText(result) {
  const lines = [
    `Boxy dev-env bootstrap (scope=${result.scope}) [${result.elapsedMs}ms]`,
    `  install: ${result.install.mode} — ${result.install.detail}`,
    `  ripgrep: ${result.ripgrep.status} (${result.ripgrep.source})${result.ripgrep.path ? ` ${result.ripgrep.path}` : ''}`,
    `  os-deps: ${result.osDeps.action} — ${result.osDeps.detail}`,
  ];

  if (result.ripgrep.exportHint) {
    lines.push(`  path:    ${result.ripgrep.exportHint}`);
  }

  return `${lines.join('\n')}\n`;
}

function printHelp() {
  process.stdout.write(
    [
      'Usage:',
      '  node scripts/dev-env.mjs doctor [--json]',
      '  node scripts/dev-env.mjs bootstrap [--scope=cli|core|host|sandbox|desktop|full] [--with-os-deps] [--json]',
      '',
      'Options:',
      '  --scope=<name>   Workspace scope to install (default: full)',
      '  --with-os-deps   On Linux, install missing bubblewrap, locales (pt_BR.UTF-8), and xvfb via apt-get',
      '  --json           Print machine-readable JSON output',
      '  --root <dir>     Override repository root directory',
      '  -h, --help       Show this help message',
      '',
    ].join('\n'),
  );
}

function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.help) {
    printHelp();

    return;
  }

  const repoRoot = opts.root ? resolve(opts.root) : DEFAULT_REPO_ROOT;

  if (opts.command === 'doctor') {
    const report = runDoctor({repoRoot});

    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(formatDoctorText(report));
    }

    if (!report.ok) process.exitCode = 1;

    return;
  }

  const result = runBootstrap({
    repoRoot,
    scope: opts.scope,
    withOsDeps: opts.withOsDeps,
    inherit: !opts.json,
  });

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(formatBootstrapText(result));
  }

  if (!result.ok) process.exitCode = 1;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
