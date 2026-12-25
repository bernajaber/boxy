import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import type {CloudSandbox} from '@n8n-werk/sandbox';

import {fetchCheckout} from '../src/cloud/cloud-move.ts';
import {localGit} from '../src/git/git-host.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

/** A "machine" that is a folder on this computer, with its git and commands run for real. */
const machine = {
  git: localGit,
  exec: async (command: string) => ({
    exitCode: 0,
    output: execFileSync('sh', ['-c', command], {encoding: 'utf8'}),
  }),
} as unknown as CloudSandbox;

test('bringing over commits to a name with brackets keeps local edits to the names it would match', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-cloud-move-')));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const [remote, local] = [join(dir, 'remote'), join(dir, 'local')];
  git(dir, 'init', '-q', '-b', 'main', remote);
  git(remote, 'config', 'user.email', 't@t');
  git(remote, 'config', 'user.name', 't');
  const write = (root: string, file: string, text: string) =>
    writeFileSync(join(root, file), text);

  for (const file of ['[id].tsx', 'i.tsx']) write(remote, file, 'base\n');
  git(remote, 'add', '.');
  git(remote, 'commit', '-qm', 'base');
  git(dir, 'clone', '-q', remote, local);
  const since = git(local, 'rev-parse', 'HEAD');

  // The same change on both sides, as after uncommitted work was sent to the cloud and committed there.
  for (const root of [remote, local]) write(root, '[id].tsx', 'sent\n');
  git(remote, 'commit', '-qam', 'sent');
  write(local, 'i.tsx', 'mine\n');

  assert.equal(await fetchCheckout(machine, remote, local, since), 1);
  assert.equal(readFileSync(join(local, '[id].tsx'), 'utf8'), 'sent\n');
  assert.equal(readFileSync(join(local, 'i.tsx'), 'utf8'), 'mine\n');
});
