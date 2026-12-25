import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  hrefPath,
  looksLikePath,
  resolveMarkdownPaths,
  revealLabel,
} from '../src/renderer/src/components/file-paths.ts';
import {shortCwd} from '../src/renderer/src/features/agent-sessions/agent-sessions-pure.ts';
import {
  formatCwdHint,
  parseOsc7Cwd,
} from '../src/renderer/src/features/terminal/terminal-osc.ts';
import {
  fileUrlToPath,
  parseWslUncDisplay,
  isAbsoluteLocalPath,
  isWindowsDrivePath,
  pathBaseName,
  splitPath,
} from '../src/renderer/src/lib/paths.ts';

test('path helpers handle POSIX, Windows drive, and WSL UNC paths', () => {
  assert.equal(isWindowsDrivePath('C:\\Users\\me\\repo'), true);
  assert.equal(isWindowsDrivePath('C:/Users/me/repo'), true);
  assert.equal(isWindowsDrivePath('/Users/me/repo'), false);

  assert.equal(isAbsoluteLocalPath('/Users/me'), true);
  assert.equal(isAbsoluteLocalPath('C:\\Users\\me'), true);
  assert.equal(
    isAbsoluteLocalPath('\\\\wsl.localhost\\Ubuntu\\home\\me'),
    true,
  );

  assert.equal(isAbsoluteLocalPath('src/app.ts'), false);

  assert.deepEqual(splitPath('C:\\Users\\me\\my-app\\'), [
    'C:',
    'Users',
    'me',
    'my-app',
  ]);

  assert.equal(pathBaseName('C:\\Users\\me\\my-app\\'), 'my-app');
  assert.equal(pathBaseName('/home/me/my-app/'), 'my-app');

  assert.equal(
    fileUrlToPath('file:///C:/Users/Alice%20Smith/repo'),
    'C:/Users/Alice Smith/repo',
  );

  assert.equal(fileUrlToPath('file:///Users/alice/repo'), '/Users/alice/repo');
});

test('file-paths handles Windows paths without treating drive letters as URI schemes', () => {
  assert.equal(looksLikePath('src\\app\\index.ts'), true);
  assert.equal(looksLikePath('C:\\Users\\me\\Makefile'), true);
  assert.equal(
    hrefPath('C:\\Users\\me\\README.md'),
    'C:\\Users\\me\\README.md',
  );

  assert.equal(
    hrefPath('file:///C:/Users/me/README.md'),
    'C:/Users/me/README.md',
  );

  assert.equal(hrefPath('https://example.com'), null);
  assert.equal(hrefPath('mailto:a@b.com'), null);

  assert.deepEqual(
    resolveMarkdownPaths('C:\\Users\\me\\README.md:12', {
      folder: 'repo',
      dir: 'docs',
    }),
    ['C:\\Users\\me\\README.md:12'],
  );

  assert.equal(revealLabel('win32'), 'Show in Explorer');
  assert.equal(revealLabel('darwin'), 'Reveal in Finder');
});

test('terminal OSC 7 and session shortCwd handle Windows paths', () => {
  assert.equal(
    parseOsc7Cwd('file:///C:/Users/me/project/'),
    'C:/Users/me/project',
  );

  assert.equal(parseOsc7Cwd('file:///C:/'), 'C:/');
  assert.equal(formatCwdHint('C:\\Users\\me\\project\\'), 'project');
  assert.equal(formatCwdHint('C:\\'), 'C:');
  assert.equal(shortCwd('C:\\Users\\me\\code\\werk'), 'code/werk');
});

test('fileUrlToPath preserves WSL UNC hosts and parseWslUncDisplay extracts distro', () => {
  assert.equal(
    fileUrlToPath('file://wsl.localhost/Ubuntu/home/dev/app/src/index.ts'),
    '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app\\src\\index.ts',
  );

  assert.deepEqual(
    parseWslUncDisplay('\\\\wsl.localhost\\Ubuntu\\home\\dev\\app'),
    {distro: 'Ubuntu', linuxPath: '/home/dev/app'},
  );

  assert.equal(parseWslUncDisplay('C:\\Users\\dev\\app'), null);
});
