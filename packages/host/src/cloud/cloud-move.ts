import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, posix} from 'node:path';

import type {CloudSandbox} from '@n8n-werk/sandbox';

import {LITERAL, localRepos} from '../git/git';
import {localGitBuffer} from '../git/git-host';

/**
 * Moving work between this computer and a project's cloud machine without pushing to origin: commits travel as git
 * bundles (so their hashes stay the same both ways), uncommitted changes as a binary diff. Bundles are binary, so they
 * cross as base64 and are decoded on the far side.
 */

/** git on this computer, its output trimmed. */
export const lgit = async (cwd: string, args: string[]) =>
  (await localRepos.git(cwd, args)).trim();

const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** Untracked files bigger than this aren't carried over. */
const MAX_UNTRACKED = 1_000_000;

async function machineRun(
  machine: CloudSandbox,
  command: string,
): Promise<string> {
  const res = await machine.exec(command, {timeoutMs: 10 * 60_000});
  if (res.exitCode !== 0)
    throw new Error(res.output.trim() || `Failed on the machine: ${command}`);

  return res.output;
}

const has = async (fn: () => Promise<unknown>) =>
  fn().then(
    () => true,
    () => false,
  );

/** What was carried over, for the thread and the result message. */
export interface Carried {
  commits: number;
  changed: number;
  skipped: string[];
}

/**
 * Puts a local checkout's state into a checkout on the machine that is on the same branch, cut from a commit origin
 * has: its unpushed commits, then its uncommitted and untracked changes.
 */
export async function sendCheckout(
  machine: CloudSandbox,
  local: string,
  remote: string,
  base: string,
): Promise<Carried> {
  const carried: Carried = {commits: 0, changed: 0, skipped: []};
  const tmp = machine.git.tempPath();
  const head = await lgit(local, ['rev-parse', 'HEAD']);

  if (head !== base) {
    carried.commits = Number(
      await lgit(local, ['rev-list', '--count', `${base}..HEAD`]),
    );

    const bundle = await localGitBuffer(local, [
      'bundle',
      'create',
      '-',
      `${base}..HEAD`,
    ]);

    await machine.git.writeFile(`${tmp}.b64`, bundle.toString('base64'));
    await machineRun(
      machine,
      `base64 -d < ${shq(`${tmp}.b64`)} > ${shq(`${tmp}.bundle`)} && cd ${shq(remote)} && git fetch -q ${shq(`${tmp}.bundle`)} HEAD && git reset -q --hard FETCH_HEAD; s=$?; rm -f ${shq(`${tmp}.b64`)} ${shq(`${tmp}.bundle`)}; exit $s`,
    );
  }

  const diff = await localGitBuffer(local, ['diff', '--binary', 'HEAD']);

  if (diff.length) {
    carried.changed += (await lgit(local, ['diff', '--name-only', 'HEAD']))
      .split('\n')
      .filter(Boolean).length;

    await machine.git.writeFile(`${tmp}.patch`, diff.toString('utf8'));
    await machine.git.git(remote, [
      'apply',
      '--whitespace=nowarn',
      `${tmp}.patch`,
    ]);

    await machine.git.remove(`${tmp}.patch`);
  }

  const untracked = (
    await localRepos.git(local, [
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
    ])
  )
    .split('\0')
    .filter(Boolean);

  for (const rel of untracked) {
    const data = await readFile(join(local, rel)).catch(() => null);

    if (!data || data.length > MAX_UNTRACKED || data.includes(0)) {
      carried.skipped.push(rel);
      continue;
    }

    const abs = posix.join(remote, rel);
    await machine.git.mkdir(posix.dirname(abs));
    await machine.git.writeFile(abs, data.toString('utf8'));
    carried.changed++;
  }

  return carried;
}

/**
 * Brings a machine checkout's commits into a local checkout on the same branch, fast-forward only. `since` is a commit
 * both sides have, so the bundle only holds what's new. Returns how many commits came over.
 */
export async function fetchCheckout(
  machine: CloudSandbox,
  remote: string,
  local: string,
  since: string,
): Promise<number> {
  const count = Number(
    await machine.git.git(remote, ['rev-list', '--count', `${since}..HEAD`]),
  );

  if (count === 0) return 0;
  const tmp = machine.git.tempPath();
  await machineRun(
    machine,
    `cd ${shq(remote)} && git bundle create -q ${shq(`${tmp}.bundle`)} ${shq(`${since}..HEAD`)} && base64 < ${shq(`${tmp}.bundle`)} | tr -d '\n' > ${shq(`${tmp}.b64`)}; s=$?; rm -f ${shq(`${tmp}.bundle`)}; exit $s`,
  );

  const b64 = await machine.git.readFile(`${tmp}.b64`);
  await machine.git.remove(`${tmp}.b64`);
  const dir = await mkdtemp(join(tmpdir(), 'n8n-werk-bundle-'));

  try {
    const file = join(dir, 'work.bundle');
    await writeFile(file, Buffer.from(b64.trim(), 'base64'));
    await localRepos.git(local, ['fetch', '-q', file, 'HEAD']);
    await clearCarriedChanges(local);
    await localRepos.git(local, ['merge', '--ff-only', '-q', 'FETCH_HEAD']);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }

  return count;
}

/**
 * Uncommitted local changes the incoming commits also touch would stop the merge. Those that match the incoming
 * version (typically ones sent to the cloud and committed there) are dropped; any that differ stop it with a clear
 * message rather than being lost.
 */
async function clearCarriedChanges(local: string): Promise<void> {
  const incoming = new Set(
    (await lgit(local, ['diff', '--name-only', 'HEAD', 'FETCH_HEAD']))
      .split('\n')
      .filter(Boolean),
  );

  const entries = (await localRepos.git(local, ['status', '--porcelain', '-z']))
    .split('\0')
    .filter(Boolean)
    .map(e => ({untracked: e.startsWith('??'), path: e.slice(3)}))
    .filter(e => incoming.has(e.path));

  const differ: string[] = [];

  for (const e of entries) {
    const mine = await lgit(local, ['hash-object', '--', e.path]).catch(
      () => '',
    );

    const theirs = await lgit(local, [
      'rev-parse',
      `FETCH_HEAD:${e.path}`,
    ]).catch(() => '');

    if (!mine || mine !== theirs) differ.push(e.path);
  }

  if (differ.length)
    throw new Error(
      `Local edits to ${differ.slice(0, 3).join(', ')}${differ.length > 3 ? '…' : ''} differ from the cloud's. Commit or discard them, then bring the commits over again.`,
    );

  for (const e of entries)
    if (e.untracked) await rm(join(local, e.path), {force: true});
    else
      await localRepos.git(local, [LITERAL, 'checkout', 'HEAD', '--', e.path]);
}

/** The newest commit of `ref` (local, or `origin/…`) the machine's repository has too, to bundle from. */
export async function sharedBase(
  local: string,
  refs: string[],
): Promise<string> {
  for (const ref of refs) {
    if (
      !(await has(() => localRepos.git(local, ['rev-parse', '--verify', ref])))
    )
      continue;

    return lgit(local, ['merge-base', 'HEAD', ref]);
  }

  throw new Error(
    `${posix.basename(local)} shares no commit with origin, so it can't be sent to the cloud. Push its base branch first.`,
  );
}

/** Whether the machine's repository has a commit. */
export function machineHas(
  machine: CloudSandbox,
  remote: string,
  sha: string,
): Promise<boolean> {
  return has(() =>
    machine.git.git(remote, ['cat-file', '-e', `${sha}^{commit}`]),
  );
}
