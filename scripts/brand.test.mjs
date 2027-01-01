import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {
  copyFileSync,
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

const brandScript = fileURLToPath(new URL('./brand.mjs', import.meta.url));

function withTempRepo(files, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'boxy-brand-test-'));

  try {
    execFileSync('git', ['init', '-q'], {cwd: dir});
    mkdirSync(join(dir, 'scripts'), {recursive: true});
    copyFileSync(brandScript, join(dir, 'scripts', 'brand.mjs'));

    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = join(dir, relPath);
      mkdirSync(dirname(fullPath), {recursive: true});
      writeFileSync(fullPath, content, 'utf8');
    }

    execFileSync('git', ['add', '.'], {cwd: dir});

    return fn(dir);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

function runBrand(cwd, args = []) {
  return spawnSync(process.execPath, ['scripts/brand.mjs', ...args], {
    cwd,
    encoding: 'utf8',
  });
}

test('detects and replaces n8n Werk, an Boxy, and .n8n-werk paths', () => {
  const uiBefore = [
    "export const title = 'Welcome to n8n Werk';",
    "export const tab = 'Open an n8n Werk tab';",
    "export const win = 'An n8n Werk window';",
    "export const voice = 'Type in an Boxy Terminal tab';",
    "export const cfg = '~/.n8n-werk/mcp.json';",
    "export const pages = '.n8n-werk/pages';",
    '',
  ].join('\n');

  const mdBefore = '# Using n8n Werk\n\nStore pages in `.n8n-werk/pages`.\n';
  const labelBefore = "export const label = 'n8n Werk';\n";
  const settingsSearchBefore =
    "export const description =\n  'Override the terminal palette when n8n Werk is in light mode.';\n";

  withTempRepo(
    {
      'apps/desktop/src/ui.ts': uiBefore,
      '.agents/skills/demo/SKILL.md': mdBefore,
      'packages/protocol/src/label.ts': labelBefore,
      'apps/desktop/src/renderer/src/features/settings/settings-search-index.ts':
        settingsSearchBefore,
    },
    dir => {
      const checkBefore = runBrand(dir, ['--check']);
      assert.equal(checkBefore.status, 1, checkBefore.stderr);
      assert.match(checkBefore.stdout, /apps\/desktop\/src\/ui\.ts/);
      assert.match(checkBefore.stdout, /\.agents\/skills\/demo\/SKILL\.md/);
      assert.match(checkBefore.stdout, /packages\/protocol\/src\/label\.ts/);
      assert.match(
        checkBefore.stdout,
        /apps\/desktop\/src\/renderer\/src\/features\/settings\/settings-search-index\.ts/,
      );

      assert.match(checkBefore.stdout, /4 files still say n8n Werk/);
      assert.equal(
        readFileSync(join(dir, 'apps/desktop/src/ui.ts'), 'utf8'),
        uiBefore,
      );

      assert.equal(
        readFileSync(
          join(
            dir,
            'apps/desktop/src/renderer/src/features/settings/settings-search-index.ts',
          ),
          'utf8',
        ),
        settingsSearchBefore,
      );

      const fix = runBrand(dir);
      assert.equal(fix.status, 0, fix.stderr);
      assert.match(fix.stdout, /4 files no longer say n8n Werk/);

      assert.equal(
        readFileSync(join(dir, 'apps/desktop/src/ui.ts'), 'utf8'),
        [
          "export const title = 'Welcome to Boxy';",
          "export const tab = 'Open a Boxy tab';",
          "export const win = 'A Boxy window';",
          "export const voice = 'Type in a Boxy Terminal tab';",
          "export const cfg = '~/.boxy/mcp.json';",
          "export const pages = '.boxy/pages';",
          '',
        ].join('\n'),
      );

      assert.equal(
        readFileSync(join(dir, '.agents/skills/demo/SKILL.md'), 'utf8'),
        '# Using Boxy\n\nStore pages in `.boxy/pages`.\n',
      );

      assert.equal(
        readFileSync(join(dir, 'packages/protocol/src/label.ts'), 'utf8'),
        "export const label = 'Boxy';\n",
      );

      assert.equal(
        readFileSync(
          join(
            dir,
            'apps/desktop/src/renderer/src/features/settings/settings-search-index.ts',
          ),
          'utf8',
        ),
        "export const description =\n  'Override the terminal palette when Boxy is in light mode.';\n",
      );

      const checkAfter = runBrand(dir, ['--check']);
      assert.equal(checkAfter.status, 0, checkAfter.stderr);
      assert.match(checkAfter.stdout, /0 files still say n8n Werk/);
    },
  );
});

test('never modifies itself, skipped files, code comments, or internal identifiers', () => {
  const internals = [
    '// Upstream n8n Werk comment and ~/.n8n-werk/config',
    '/* Block comment mentioning n8n Werk and an Boxy */',
    "import {foo} from '@n8n-werk/protocol';",
    'export const api = window.n8nWerk;',
    'export const flag = process.env.WERK_INTERVIEW_URL;',
    "export const mod = '.werkmod';",
    "export const scheme = 'werk://scratchpad/1';",
    "export const url = 'https://hooks.n8n-werk.dev/v2/ingest';",
    "export const scan = 'scan Boxy carefully';",
    'export {foo};',
    '',
  ].join('\n');

  const serverEnv = "export const dir = '~/.n8n-werk-server';\n";
  const factoryResetTest = "export const legacy = 'n8n Werk';\n";
  const connectTest = "export const legacy = 'n8n Werk';\n";
  const changelog = '## 1.0.0\n\n- Initial n8n Werk release\n';

  withTempRepo(
    {
      'packages/core/src/internals.ts': internals,
      'apps/server/src/env.ts': serverEnv,
      'apps/desktop/test/factory-reset.test.ts': factoryResetTest,
      'apps/cli/test/connect.test.ts': connectTest,
      'packages/host/CHANGELOG.md': changelog,
    },
    dir => {
      const scriptBefore = readFileSync(
        join(dir, 'scripts', 'brand.mjs'),
        'utf8',
      );

      const checkResult = runBrand(dir, ['--check']);
      assert.equal(checkResult.status, 0, checkResult.stderr);
      assert.match(checkResult.stdout, /0 files still say n8n Werk/);

      const fixResult = runBrand(dir);
      assert.equal(fixResult.status, 0, fixResult.stderr);
      assert.match(fixResult.stdout, /0 files no longer say n8n Werk/);

      assert.equal(
        readFileSync(join(dir, 'scripts', 'brand.mjs'), 'utf8'),
        scriptBefore,
      );

      assert.equal(
        readFileSync(join(dir, 'packages/core/src/internals.ts'), 'utf8'),
        internals,
      );

      assert.equal(
        readFileSync(join(dir, 'apps/server/src/env.ts'), 'utf8'),
        serverEnv,
      );

      assert.equal(
        readFileSync(
          join(dir, 'apps/desktop/test/factory-reset.test.ts'),
          'utf8',
        ),
        factoryResetTest,
      );

      assert.equal(
        readFileSync(join(dir, 'apps/cli/test/connect.test.ts'), 'utf8'),
        connectTest,
      );

      assert.equal(
        readFileSync(join(dir, 'packages/host/CHANGELOG.md'), 'utf8'),
        changelog,
      );
    },
  );
});

test('exits cleanly when git grep finds no matching files', () => {
  withTempRepo(
    {
      'apps/desktop/src/clean.ts': 'export const version = 1;\n',
    },
    dir => {
      const checkResult = runBrand(dir, ['--check']);
      assert.equal(checkResult.status, 0, checkResult.stderr);
      assert.match(checkResult.stdout, /0 files still say n8n Werk/);
    },
  );
});
