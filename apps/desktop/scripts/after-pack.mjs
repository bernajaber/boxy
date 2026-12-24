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
import {join} from 'node:path';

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

function preparePostgres(unpackedModules, mac, targetArch) {
  let chmodCount = 0;
  // The AppImage mount is read-only: fix paths and permissions at build time.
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

      const binDir = join(nativeDir, 'bin');

      if (existsSync(binDir)) {
        for (const bin of readdirSync(binDir, {withFileTypes: true})) {
          if (bin.isFile() && ensureExecutable(join(binDir, bin.name))) {
            chmodCount += 1;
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

export default async function afterPack(context) {
  const mac = context.electronPlatformName === 'darwin';
  if (!mac && context.electronPlatformName !== 'linux') return;

  const targetArch = LIPO_ARCH[context.arch];
  const nodeArch = NODE_ARCH[context.arch];
  const resources = mac
    ? join(
        context.appOutDir,
        context.packager.appInfo.productFilename + '.app',
        'Contents',
        'Resources',
      )
    : join(context.appOutDir, 'resources');

  if (!mac) {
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
    } else {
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
    }
  }

  const unpackedModules = join(resources, 'app.asar.unpacked', 'node_modules');

  let chmodCount = preparePostgres(unpackedModules, mac, targetArch);

  // 2. Strip unused node-pty prebuild architectures and ensure spawn-helper is executable before signing.
  const nodePtyDir = join(unpackedModules, 'node-pty');

  if (existsSync(nodePtyDir)) {
    const prebuildsDir = join(nodePtyDir, 'prebuilds');

    if (nodeArch && existsSync(prebuildsDir)) {
      for (const entry of readdirSync(prebuildsDir, {withFileTypes: true})) {
        if (!entry.isDirectory()) continue;

        if (entry.name !== `${context.electronPlatformName}-${nodeArch}`) {
          rmSync(join(prebuildsDir, entry.name), {
            recursive: true,
            force: true,
          });
        }
      }
    }

    const helperCandidates = [
      join(nodePtyDir, 'build', 'Release', 'spawn-helper'),
      ...(nodeArch
        ? [
            join(
              prebuildsDir,
              `${context.electronPlatformName}-${nodeArch}`,
              'spawn-helper',
            ),
          ]
        : []),
    ];

    for (const helper of helperCandidates) {
      if (ensureExecutable(helper)) chmodCount += 1;
    }
  }

  // 3. Ensure bundled ripgrep binary is executable before signing.
  const vscodeScopeDir = join(unpackedModules, '@vscode');

  if (existsSync(vscodeScopeDir)) {
    for (const entry of readdirSync(vscodeScopeDir, {withFileTypes: true})) {
      if (!entry.isDirectory() || !entry.name.startsWith('ripgrep')) continue;

      if (ensureExecutable(join(vscodeScopeDir, entry.name, 'bin', 'rg'))) {
        chmodCount += 1;
      }
    }
  }

  // 4. Ensure the `boxy` launcher (Resources/bin/boxy, electron-builder.yml) is executable before signing.
  if (mac && ensureExecutable(join(resources, 'bin', 'boxy'))) {
    chmodCount += 1;
  }

  if (chmodCount > 0) {
    console.log(
      `  • ensured executable permissions on ${chmodCount} bundled binary(ies)`,
    );
  }
}
