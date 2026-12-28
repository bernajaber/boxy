// Packs `werk` (and its legacy `loop` alias) into one installable tarball, out/werk-cli-<version>.tgz: the bundle and
// the files beside it, with the packages it can't bundle as real dependencies, so npm installs their platform binaries on
// the machine it lands on. Upgrading globally from `@n8n-loop/cli` requires uninstalling the old package first so npm
// does not hit EEXIST on the shared `loop` bin:
//
//   pnpm --filter @n8n-werk/cli package
//   npm uninstall -g @n8n-loop/cli && npm install -g apps/cli/out/werk-cli-<version>.tgz
import {execFileSync} from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

// Builds dist/ as it's imported.
import {external, version} from './build.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(root, 'out');
const stage = resolve(out, 'stage');
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

rmSync(stage, {recursive: true, force: true});
mkdirSync(stage, {recursive: true});
// The app's resolve hook (scripts/build.mjs) is for the copy in the app; npm installs real dependencies instead.
cpSync(resolve(root, 'dist'), resolve(stage, 'dist'), {
  recursive: true,
  filter: from => from !== resolve(root, 'dist/app-modules.mjs'),
});

cpSync(
  resolve(root, '../../THIRD_PARTY_NOTICES.txt'),
  resolve(stage, 'THIRD_PARTY_NOTICES.txt'),
);

writeFileSync(
  resolve(stage, 'package.json'),
  `${JSON.stringify(
    {
      name: '@n8n-werk/cli',
      version,
      private: true,
      description: 'Boxy in the terminal',
      type: 'module',
      bin: {werk: 'dist/werk.mjs', loop: 'dist/werk.mjs'},
      engines: {node: '>=24'},
      // The versions this checkout built and tested with.
      dependencies: Object.fromEntries(
        external.map(name => [
          name,
          readJson(resolve(root, 'node_modules', name, 'package.json')).version,
        ]),
      ),
    },
    null,
    2,
  )}\n`,
);

const [{filename}] = JSON.parse(
  execFileSync('npm', ['pack', '--json', '--pack-destination', out], {
    cwd: stage,
    encoding: 'utf8',
  }),
);

const tarball = resolve(out, `werk-cli-${version}.tgz`);
renameSync(resolve(out, filename), tarball);
rmSync(stage, {recursive: true, force: true});
console.log(tarball);
