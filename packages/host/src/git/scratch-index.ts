import {createHash} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {readFile, rename, rm, stat, utimes, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setImmediate as nextTurn} from 'node:timers/promises';

import {localGit, localGitWithInput} from './git-host.ts';

const git = localGit.gitRaw;

/** The fixed part of an index entry, up to its name (see gitformat-index). */
const ENTRY_BYTES = 62;
/** Repositories with fewer files are hashed again sooner than their index is checked. */
const FEWEST_FILES = 2000;
/** How many files are checked before other work gets a turn. */
const CHECK_BATCH = 500;

interface Entry {
  name: Buffer;
  fixed: Buffer;
}

/** The entries of an index file. Extensions are left out; a damaged file throws or gives entries that match nothing. */
function parseIndex(data: Buffer): Entry[] {
  const version = data.readUInt32BE(4);
  if (data.toString('latin1', 0, 4) !== 'DIRC' || version < 2 || version > 4)
    throw new Error('Not an index this can read.');

  const entries: Entry[] = [];
  let at = 12;
  let name: Buffer = Buffer.alloc(0);

  for (let left = data.readUInt32BE(8); left > 0; left--) {
    const fixed = data.subarray(at, at + ENTRY_BYTES);
    const extended = fixed.readUInt16BE(60) & 0x4000;
    let from = at + ENTRY_BYTES + (extended ? 2 : 0);
    let kept = 0;

    if (version === 4) {
      // The name starts with the previous one, less this many bytes from its end.
      let byte = data.readUInt8(from++);
      let cut = byte & 127;

      while (byte & 128) {
        byte = data.readUInt8(from++);
        cut = (cut + 1) * 128 + (byte & 127);
      }

      kept = name.length - cut;
    }

    const end = data.indexOf(0, from);
    if (end < 0 || kept < 0) throw new Error('The index is damaged.');
    const rest = data.subarray(from, end);
    name = kept ? Buffer.concat([name.subarray(0, kept), rest]) : rest;
    entries.push({name, fixed});
    at = version === 4 ? end + 1 : at + ((end - at + 8) & ~7);
  }

  return entries;
}

function writeIndex(entries: Entry[]): Buffer {
  const header = Buffer.from('DIRC\0\0\0\x02\0\0\0\0', 'latin1');
  header.writeUInt32BE(entries.length, 8);

  const body = Buffer.concat([
    header,
    ...entries.flatMap(({name, fixed}) => [
      fixed,
      name,
      Buffer.alloc(8 - ((ENTRY_BYTES + name.length) % 8)),
    ]),
  ]);

  return Buffer.concat([body, createHash('sha1').update(body).digest()]);
}

/**
 * Whether the file is exactly as it was when git hashed it for this entry. Stricter than git, which on macOS compares
 * whole seconds, and can be told to ignore the changed time (`core.trustctime`) or the file (assume-unchanged,
 * skip-worktree).
 */
function unchanged(top: Buffer, {name, fixed}: Entry): boolean {
  // Any flag above the name's length: assume-unchanged, a merge stage, skip-worktree or intent-to-add.
  if (fixed.readUInt16BE(60) & 0xf000) return false;
  const type = fixed.readUInt32BE(24) & 0o170000;
  if (type !== 0o100000 && type !== 0o120000) return false;

  const file = lstatSync(Buffer.concat([top, name]), {
    bigint: true,
    throwIfNoEntry: false,
  });

  const time = (offset: number) =>
    BigInt(fixed.readUInt32BE(offset)) * 1_000_000_000n +
    BigInt(fixed.readUInt32BE(offset + 4));

  return (
    file !== undefined &&
    // A changed time in whole seconds, as some disks keep it, could hide an edit within the same second.
    fixed.readUInt32BE(4) !== 0 &&
    file.ctimeNs === time(0) &&
    file.mtimeNs === time(8) &&
    BigInt.asUintN(32, file.ino) === BigInt(fixed.readUInt32BE(20)) &&
    file.size === BigInt(fixed.readUInt32BE(36))
  );
}

async function unchangedFiles(top: string, entries: Entry[]): Promise<Entry[]> {
  const prefix = Buffer.from(top);
  const found: Entry[] = [];

  for (let i = 0; i < entries.length; i += CHECK_BATCH) {
    for (const e of entries.slice(i, i + CHECK_BATCH))
      if (unchanged(prefix, e)) found.push(e);

    await nextTurn();
  }

  return found;
}

/** Attributes under which what git stores is what's on disk, given that it stored the same before. */
const STORED_AS_IS = ['!text !eol !crlf', 'text=auto', '-text'].map(
  text => `:(top,exclude,attr:!filter !ident !working-tree-encoding ${text})`,
);

const storedHash = ({fixed}: Entry) => fixed.toString('hex', 40, 60);

/** The size git stores for each entry. One that differs from the file's was hashed through a filter or line-ending rule. */
async function storedSizes(top: string, entries: Entry[]): Promise<string[]> {
  const sizes = await localGitWithInput(
    top,
    ['cat-file', '--buffer', '--batch-check=%(objectsize)'],
    entries.map(e => `${storedHash(e)}\n`).join(''),
  );

  return sizes.toString().split('\n');
}

/**
 * Gives a scratch index that holds `tree` what the real index knows about files that are still as git last hashed
 * them, so the git commands that follow don't hash the whole repository again. Files there's any doubt about are left
 * for git to hash. The real index is only read, and when it's of no use the scratch one stays as it is.
 */
export async function keepKnownFiles(
  index: string,
  root: string,
  tree: string,
  fewestFiles = FEWEST_FILES,
): Promise<void> {
  const next = `${index}-known`;

  const list = async (...args: string[]) =>
    (
      await git(root, ['ls-files', '-z', '--full-name', ...args], {
        GIT_INDEX_FILE: index,
        GIT_NO_LAZY_FETCH: '1',
      })
    )
      .split('\0')
      .filter(Boolean);

  try {
    if ((await readFile(index)).readUInt32BE(8) < fewestFiles) return;

    const [top, real] = (
      await git(root, [
        'rev-parse',
        '--path-format=absolute',
        '--show-toplevel',
        '--git-path',
        'index',
      ])
    ).split('\n') as [string, string];

    // Taken before reading, and in whole seconds: too old only makes git check more files itself.
    const written = Math.floor((await stat(real)).mtimeMs / 1000);

    const entries = parseIndex(await readFile(real));

    const [ruled, ruleFiles, known] = await Promise.all([
      // Filters and line-ending rules can change without the file, so git hashes the files they apply to every time.
      list('--', ':(top)', ...STORED_AS_IS),
      list('--stage', '--', ':(top,glob)**/.gitattributes'),
      unchangedFiles(join(top, '/'), entries),
    ]);

    // Which files git applies a deleted rule to depends on which ones it hashes first, so with any rule file changed
    // it hashes them all.
    const sameRules = new Set(
      known
        .filter(e => e.name.toString().endsWith('.gitattributes'))
        .map(e => `${storedHash(e)} 0\t${e.name.toString()}`),
    );

    if (ruleFiles.some(f => !sameRules.has(f.slice(f.indexOf(' ') + 1))))
      return;

    const doubtful = new Set(ruled);
    const sizes = await storedSizes(top, known);
    const sure = known.filter(
      (e, i) =>
        sizes[i] === String(e.fixed.readUInt32BE(36)) &&
        !doubtful.has(e.name.toString()),
    );

    await writeFile(next, writeIndex(sure));
    await utimes(next, written, written);
    // Without the flag, a sparse index folds away the folders not checked out, which hooks would notice.
    await git(top, ['read-tree', '--reset', '--no-sparse-checkout', tree], {
      GIT_INDEX_FILE: next,
    });

    await rename(next, index);
  } catch {
    // The scratch index is complete without this; the commands using it only take longer.
  } finally {
    await rm(next, {force: true});
    // Left by a git killed midway.
    await rm(`${next}.lock`, {force: true});
  }
}
