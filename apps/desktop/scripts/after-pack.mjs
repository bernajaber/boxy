// Prepare native executables for read-only AppImages and signed macOS bundles.
// macOS also shrinks the unpacked `@embedded-postgres/darwin-*` native tree:
//
// 1. Deduplicates byte-identical `.dylib` copies in `native/lib` into relative symlinks. Upstream's `pg-symlinks.json`
//    is empty in 17.12.0-beta.19, so npm/electron-builder ships e.g. three 55 MB copies of `libicudata`.
// 2. Strips the unused architecture slice from universal Mach-O binaries/libs via `lipo -thin` so an arm64-only app
//    doesn't ship x86_64 slices (and doesn't pay to sign them).
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {WINDOWS_SANDBOX_CS} from '@n8n-werk/sandbox/windows-sandbox-source';

/**
 * electron-builder Arch enum values (from builder-util): ia32=0, x64=1, armv7l=2, arm64=3, universal=4.
 * Map to macOS `lipo` arch names and Node `process.arch` names.
 */
const LIPO_ARCH = {
  1: 'x86_64',
  3: 'arm64',
};

const NODE_ARCH = {
  1: 'x64',
  3: 'arm64',
};

/** Ensures a bundled executable has 0755 before code signing so nothing ever needs to chmod inside .app at runtime. */
function ensureExecutable(filePath) {
  if (!existsSync(filePath)) return false;
  const st = lstatSync(filePath);
  if (!st.isFile()) return false;
  const mode = statSync(filePath).mode & 0o777;
  if ((mode & 0o755) === 0o755) return false;
  chmodSync(filePath, mode | 0o755);

  return true;
}

function sha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }

  return out;
}

/** Replaces byte-identical `.dylib` files in `libDir` with relative symlinks to the longest (most-versioned) name. */
function dedupDylibs(libDir) {
  if (!existsSync(libDir)) return 0;

  const byHash = new Map();

  for (const entry of readdirSync(libDir, {withFileTypes: true})) {
    if (!entry.isFile() || !entry.name.endsWith('.dylib')) continue;
    const full = join(libDir, entry.name);
    const hash = sha256(full);
    const group = byHash.get(hash) ?? [];
    group.push(entry.name);
    byHash.set(hash, group);
  }

  let savedBytes = 0;

  for (const names of byHash.values()) {
    if (names.length < 2) continue;
    // Keep the most specific versioned filename (e.g. `libicudata.68.2.dylib`) as the real file and symlink aliases
    // (`libicudata.68.dylib`, `libicudata.dylib`) to it, matching standard Unix/macOS library layout.
    names.sort((a, b) => b.length - a.length || a.localeCompare(b));
    const [canonical, ...aliases] = names;
    const size = lstatSync(join(libDir, canonical)).size;

    for (const alias of aliases) {
      const aliasPath = join(libDir, alias);
      unlinkSync(aliasPath);
      symlinkSync(canonical, aliasPath);
      savedBytes += size;
    }
  }

  return savedBytes;
}

/** Checks whether a file starts with a Mach-O universal (fat) magic header. */
function isFatMachO(filePath) {
  let fd;

  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(4);
    if (readSync(fd, buf, 0, 4, 0) < 4) return false;
    const magic = buf.readUInt32BE(0);

    return (
      magic === 0xcafebabe ||
      magic === 0xbebafeca ||
      magic === 0xcafebabf ||
      magic === 0xbfbafeca
    );
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Strips fat Mach-O files under `nativeDir` down to `targetArch` using `lipo`. */
function thinUniversalBinaries(nativeDir, targetArch) {
  let savedBytes = 0;

  for (const filePath of walkFiles(nativeDir)) {
    if (!isFatMachO(filePath)) continue;
    let archs;

    try {
      archs = execFileSync('lipo', ['-archs', filePath], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .trim()
        .split(/\s+/);
    } catch {
      continue;
    }

    if (archs.length < 2 || !archs.includes(targetArch)) continue;

    const before = lstatSync(filePath).size;
    const tmpPath = `${filePath}.thin`;
    execFileSync('lipo', ['-thin', targetArch, filePath, '-output', tmpPath]);
    renameSync(tmpPath, filePath);
    savedBytes += before - lstatSync(filePath).size;
  }

  return savedBytes;
}

function preparePostgres(unpackedModules, platform, targetArch) {
  let chmodCount = 0;
  const mac = platform === 'darwin';
  const posix = platform !== 'win32';
  // The AppImage mount is read-only, and Electron on all OSes resolves unpacked modules inside app.asar.
  const pgScopeDir = join(unpackedModules, '@embedded-postgres');

  if (existsSync(pgScopeDir)) {
    let dedupSaved = 0;
    let thinSaved = 0;

    for (const entry of readdirSync(pgScopeDir, {withFileTypes: true})) {
      if (!entry.isDirectory()) continue;
      const pkgDir = join(pgScopeDir, entry.name);
      const nativeDir = join(pkgDir, 'native');
      if (!existsSync(nativeDir)) continue;

      // Electron resolves the platform package to `app.asar/...` even when the package is in
      // `asarUnpack`, so `dist/index.js`'s `import.meta.url`-relative binary paths point inside `app.asar` and fail
      // `spawn`/`chmod` with ENOTDIR. Patch the unpacked copy Electron reads.
      const distIndex = join(pkgDir, 'dist', 'index.js');

      if (existsSync(distIndex)) {
        const src = readFileSync(distIndex, 'utf8');
        const patched = src.replace(
          'const __dirname = path.dirname(fileURLToPath(import.meta.url));',
          "const __dirname = path.dirname(fileURLToPath(import.meta.url)).replace(/app\\.asar(?=[\\\\/])/, 'app.asar.unpacked');",
        );

        if (patched !== src) writeFileSync(distIndex, patched);
      }

      if (mac) dedupSaved += dedupDylibs(join(nativeDir, 'lib'));

      if (mac && targetArch) {
        thinSaved += thinUniversalBinaries(nativeDir, targetArch);
      }

      if (posix) {
        const binDir = join(nativeDir, 'bin');

        if (existsSync(binDir)) {
          for (const bin of readdirSync(binDir, {withFileTypes: true})) {
            if (bin.isFile() && ensureExecutable(join(binDir, bin.name))) {
              chmodCount += 1;
            }
          }
        }
      }
    }

    if (mac) {
      const mb = bytes => (bytes / (1024 * 1024)).toFixed(1);
      console.log(
        `  • slimmed @embedded-postgres  dedupSaved=${mb(dedupSaved)}MB thinSaved=${mb(thinSaved)}MB`,
      );
    }
  }

  return chmodCount;
}

/**
 * Declarative platform-scoped post-pack steps so adding or changing an OS step
 * never hides behind nested `if (!mac && ...)` early returns.
 */
const STEPS = [
  {
    name: 'bundle-bubblewrap',
    platforms: ['linux'],
    run({resources, nodeArch}) {
      if (nodeArch !== 'x64') throw new Error('Bubblewrap requires Linux x64');
      const dest = join(resources, 'bubblewrap');
      // Pass only the recipe, never the working tree, to the build container.
      const recipe = readFileSync(
        new URL('./bubblewrap.Dockerfile', import.meta.url),
      );

      const cacheDir = process.env.WERK_BWRAP_CACHE_DIR;
      const cacheValid =
        Boolean(cacheDir) &&
        existsSync(join(cacheDir, 'bwrap')) &&
        existsSync(join(cacheDir, 'COPYING')) &&
        existsSync(join(cacheDir, 'Dockerfile')) &&
        readFileSync(join(cacheDir, 'Dockerfile')).equals(recipe);

      if (cacheValid) {
        cpSync(cacheDir, dest, {recursive: true});
        ensureExecutable(join(dest, 'bwrap'));

        return 0;
      }

      execFileSync(
        'docker',
        [
          'build',
          '--platform',
          'linux/amd64',
          '--output',
          'type=local,dest=' + dest,
          '-',
        ],
        {
          input: recipe,
          stdio: ['pipe', 'inherit', 'inherit'],
        },
      );

      writeFileSync(join(dest, 'Dockerfile'), recipe);

      if (cacheDir) {
        rmSync(cacheDir, {recursive: true, force: true});
        mkdirSync(cacheDir, {recursive: true});
        cpSync(dest, cacheDir, {recursive: true});
      }

      return 0;
    },
  },
  {
    name: 'prepare-postgres',
    platforms: ['darwin', 'linux', 'win32'],
    run({unpackedModules, platform, targetArch}) {
      return preparePostgres(unpackedModules, platform, targetArch);
    },
  },
  {
    name: 'compile-win-sandbox',
    platforms: ['win32'],
    async run({resources, packager}) {
      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      const csc = [
        join(sysRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
        join(sysRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
      ].find(p => existsSync(p));

      if (!csc) {
        throw new Error(
          'Missing .NET Framework csc.exe required to pre-compile werk-win-sandbox.exe',
        );
      }

      const outDir = join(resources, 'win-sandbox');
      mkdirSync(outDir, {recursive: true});
      const outExe = join(outDir, 'werk-win-sandbox.exe');
      const csPath = join(tmpdir(), `werk-win-sandbox-${process.pid}.cs`);

      try {
        writeFileSync(csPath, WINDOWS_SANDBOX_CS, 'utf8');
        execFileSync(
          csc,
          ['/nologo', '/optimize+', '/target:exe', `/out:${outExe}`, csPath],
          {stdio: 'inherit', windowsHide: true, timeout: 30_000},
        );
      } finally {
        try {
          unlinkSync(csPath);
        } catch {}
      }

      console.log(`  • pre-compiled win-sandbox/werk-win-sandbox.exe`);
      // electron-builder only signs what it copied itself. Without a signing config this does nothing.
      await packager.signIf(outExe);

      return 0;
    },
  },
  {
    name: 'bundle-vc-runtime',
    platforms: ['win32'],
    run({unpackedModules}) {
      // App-local deployment of MSVC runtime DLLs beside postgres.exe / initdb.exe so bare Windows
      // machines without VC++ Redistributable installed can start embedded Postgres without UAC.
      const pgBinDir = join(
        unpackedModules,
        '@embedded-postgres',
        'windows-x64',
        'native',
        'bin',
      );

      if (!existsSync(pgBinDir)) return 0;

      const system32 = join(
        process.env.SystemRoot || 'C:\\Windows',
        'System32',
      );

      let copied = 0;

      for (const [dll, required] of [
        ['vcruntime140.dll', true],
        ['vcruntime140_1.dll', false],
        ['msvcp140.dll', false],
      ]) {
        const src = join(system32, dll);

        if (!existsSync(src)) {
          if (required) {
            throw new Error(
              `Missing required VC++ runtime DLL at ${src} for embedded Postgres`,
            );
          }

          continue;
        }

        cpSync(src, join(pgBinDir, dll));
        copied += 1;
      }

      console.log(
        `  • bundled ${copied} VC++ runtime DLLs beside embedded-postgres`,
      );

      return 0;
    },
  },
  {
    name: 'prune-node-pty-prebuilds',
    platforms: ['darwin', 'linux', 'win32'],
    run({unpackedModules, platform, nodeArch}) {
      const prebuildsDir = join(unpackedModules, 'node-pty', 'prebuilds');
      if (!nodeArch || !existsSync(prebuildsDir)) return 0;

      for (const entry of readdirSync(prebuildsDir, {withFileTypes: true})) {
        if (!entry.isDirectory()) continue;

        if (entry.name !== `${platform}-${nodeArch}`) {
          rmSync(join(prebuildsDir, entry.name), {
            recursive: true,
            force: true,
          });
        }
      }

      return 0;
    },
  },
  {
    name: 'chmod-node-pty-helper',
    platforms: ['darwin', 'linux'],
    run({unpackedModules, platform, nodeArch}) {
      const nodePtyDir = join(unpackedModules, 'node-pty');
      if (!existsSync(nodePtyDir)) return 0;
      const prebuildsDir = join(nodePtyDir, 'prebuilds');

      const candidates = [
        join(nodePtyDir, 'build', 'Release', 'spawn-helper'),
        ...(nodeArch
          ? [join(prebuildsDir, `${platform}-${nodeArch}`, 'spawn-helper')]
          : []),
      ];

      return candidates.filter(ensureExecutable).length;
    },
  },
  {
    name: 'chmod-ripgrep',
    platforms: ['darwin', 'linux'],
    run({unpackedModules}) {
      const vscodeScopeDir = join(unpackedModules, '@vscode');
      if (!existsSync(vscodeScopeDir)) return 0;
      let count = 0;

      for (const entry of readdirSync(vscodeScopeDir, {withFileTypes: true})) {
        if (!entry.isDirectory() || !entry.name.startsWith('ripgrep')) continue;

        if (ensureExecutable(join(vscodeScopeDir, entry.name, 'bin', 'rg'))) {
          count += 1;
        }
      }

      return count;
    },
  },
  {
    name: 'chmod-boxy-launcher',
    platforms: ['darwin'],
    run({resources}) {
      return ensureExecutable(join(resources, 'bin', 'boxy')) ? 1 : 0;
    },
  },
];

export default async function afterPack(context) {
  const platform = context.electronPlatformName;
  const targetArch = LIPO_ARCH[context.arch];
  const nodeArch = NODE_ARCH[context.arch];
  const resources =
    platform === 'darwin'
      ? join(
          context.appOutDir,
          context.packager.appInfo.productFilename + '.app',
          'Contents',
          'Resources',
        )
      : join(context.appOutDir, 'resources');

  const unpackedModules = join(resources, 'app.asar.unpacked', 'node_modules');
  const ctx = {
    platform,
    targetArch,
    nodeArch,
    resources,
    unpackedModules,
    packager: context.packager,
  };

  let chmodCount = 0;

  for (const step of STEPS) {
    if (step.platforms.includes(platform)) chmodCount += await step.run(ctx);
  }

  if (chmodCount > 0) {
    console.log(
      `  • ensured executable permissions on ${chmodCount} bundled binary(ies)`,
    );
  }
}
