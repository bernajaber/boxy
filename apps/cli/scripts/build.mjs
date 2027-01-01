import {
  chmodSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import {createRequire} from 'node:module';
import {basename, dirname, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import {build} from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(root, process.env.BOXY_CLI_OUT_DIR || 'dist');
const outfile = process.env.BOXY_CLI_OUT_DIR
  ? resolve(outDir, 'werk.mjs')
  : resolve(root, 'dist/werk.mjs');

/** The release's version, which the desktop app carries (scripts/release.mjs): `boxy --version` prints it. */
export const {version} = JSON.parse(
  readFileSync(resolve(root, '../desktop/package.json'), 'utf8'),
);

const isReleaseBuild =
  process.env.N8N_WERK_RELEASE_BUILD === '1' ||
  process.env.N8N_LOOP_RELEASE_BUILD === '1';

mkdirSync(dirname(outfile), {recursive: true});

/** `?raw` imports (the host's prompts, styles and scripts) as their text, as Vite and the host's raw-loader load them. */
const raw = {
  name: 'raw',
  setup(b) {
    b.onResolve({filter: /\?raw$/}, args => {
      const file = resolve(args.resolveDir, args.path.slice(0, -'?raw'.length));

      // Named relative to here, so the bundle doesn't carry the build machine's paths.
      return {path: relative(root, file), namespace: 'raw', pluginData: file};
    });

    b.onLoad({filter: /.*/, namespace: 'raw'}, args => ({
      contents: readFileSync(args.pluginData, 'utf8'),
      loader: 'text',
    }));
  },
};

/** The host package, whose files the bundle copies beside itself. */
const hostPackage = createRequire(import.meta.url).resolve('@n8n-werk/host');

/**
 * Packages that find files next to themselves (ripgrep's binary, Postgres', sharp's native module,
 * Playwright's driver), so they can't be bundled: dependencies of this package, installed with it
 * (scripts/package.mjs).
 */
export const external = [
  '@vscode/ripgrep',
  'embedded-postgres',
  'playwright-core',
  'sharp',
];

await build({
  entryPoints: [resolve(root, 'src/index.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  sourcemap: false,
  logLevel: 'info',
  external,
  define: {
    __WERK_VERSION__: JSON.stringify(version),
    __RELEASE_BUILD__: JSON.stringify(isReleaseBuild),
  },
  plugins: [raw],
  banner: {
    js: [
      '#!/usr/bin/env node',
      'import {createRequire as __loopCreateRequire} from "node:module";',
      'const require = __loopCreateRequire(import.meta.url);',
    ].join('\n'),
  },
});

chmodSync(outfile, 0o755);

/**
 * The folder watcher's thread (packages/host/src/dir-watch.ts), which the host starts from a file of its own: built
 * beside the bundle, where src/host/connect.ts finds it.
 */
await build({
  entryPoints: [resolve(dirname(hostPackage), 'dir-watch-thread.ts')],
  outfile: resolve(outDir, 'dir-watch-thread.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  logLevel: 'info',
});

/**
 * The canvas kit's files (packages/host/src/canvas/canvas-assets.ts), which the bundle can't find from where it is:
 * copied beside it, as the app's build does, for checking pages the agent shows.
 */
const kitDir = resolve(outDir, 'kit');
mkdirSync(kitDir, {recursive: true});

for (const file of [
  'mermaid/dist/mermaid.min.js',
  'elkjs/lib/elk.bundled.js',
  '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2',
]) {
  const from = createRequire(hostPackage).resolve(file);
  copyFileSync(from, resolve(kitDir, basename(from)));
}

/** The skills shipped with the host (src/host/connect.ts), beside the bundle as the app ships them. */
cpSync(resolve(dirname(hostPackage), '../skills'), resolve(outDir, 'skills'), {
  recursive: true,
});

/**
 * The desktop app ships this build in `Resources/cli` and runs it with its own binary (apps/desktop/resources/bin/boxy),
 * which loads this hook first. There's no `node_modules` beside the bundle: the hook resolves the packages it can't
 * bundle from the app's `app.asar`, which holds them with every dependency they have. The npm tarball leaves it out
 * (scripts/package.mjs).
 */
writeFileSync(
  resolve(outDir, 'app-modules.mjs'),
  `// Written by apps/cli/scripts/build.mjs.
import {registerHooks} from 'node:module';

const APP = new URL('../app.asar/package.json', import.meta.url).href;
const EXTERNAL = new Set(${JSON.stringify(external)});

registerHooks({
  resolve(specifier, context, next) {
    const name = specifier
      .split('/')
      .slice(0, specifier.startsWith('@') ? 2 : 1)
      .join('/');

    return next(
      specifier,
      EXTERNAL.has(name) ? {...context, parentURL: APP} : context,
    );
  },
});
`,
);
