import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

import {isPrivateUrl} from '../src/private-paths.ts';

test('what holds a key or a sign-in in the data folder is private, and the rest is not', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'loop-private-'));

  const refused = (name: string) => {
    const file = join(dataDir, name);
    mkdirSync(dirname(file), {recursive: true});
    writeFileSync(file, '');

    return isPrivateUrl(pathToFileURL(file).href, dataDir);
  };

  for (const name of [
    'auth.json',
    'auth.json.12.1.tmp',
    'database/pg/base/1',
    'mcp/servers.json',
    'cli-browser/Default/Cookies',
    'Partitions/rokura-browser/Cookies',
  ])
    assert.equal(refused(name), true, name);

  for (const name of [
    'settings.json',
    'mcp/follows.json',
    'worktrees/p/w/repo/auth.json',
    'threads/t/saved.html',
  ])
    assert.equal(refused(name), false, name);

  assert.equal(isPrivateUrl('file://elsewhere/share/page.html', dataDir), true);
});
