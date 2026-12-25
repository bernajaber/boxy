import {randomUUID} from 'node:crypto';
import {
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {lstat, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, relative} from 'node:path';
import {
  setImmediate as nextTurn,
  setTimeout as wait,
} from 'node:timers/promises';

import type {CoreEvent} from '@n8n-werk/protocol';
import type {SharedChoice} from '@n8n-werk/protocol/host-api/inputs';
import type {LineCount, SharedFile} from '@n8n-werk/protocol/host-api/types';

import {locateFile} from '../locate-file';
import {mapLimit} from '../map-limit';
import {git, LITERAL} from './git';
import {localGit, localGitWithInput, withOneGitSlot} from './git-host';

interface Folder {
  name: string;
  path: string;
}

/** One change a thread's agent made to a file with its editing tools. */
export type Edit =
  | {kind: 'write'}
  | {kind: 'edit'; old: string; new: string; all: boolean};

/** A thread's edits to one file, by the path its tool call gave. */
export interface PathEdits {
  path: string;
  edits: Edit[];
}

/**
 * A thread whose edits might overlap with the committing thread's. Only its edits are kept, which are a small part of
 * its events, so they can be cached instead of reading the whole thread again.
 */
export interface OtherThread {
  id: string;
  title: string;
  edits: PathEdits[];
}

/** A file to commit: all of it as it is on disk, or `content`, which holds just the thread's own edits. */
interface Planned {
  path: string;
  rel: string;
  content: string | null;
}

/** Every successful edit_file, multi_edit and write_file call in a thread's events, in order, by absolute path. */
export function threadEdits(
  folders: Folder[],
  events: readonly CoreEvent[],
): Map<string, Edit[]> {
  return resolveEdits(folders, editsIn(events));
}

/** Every successful edit_file, multi_edit and write_file call in a thread's events, in order, by the path it gave. */
export function editsIn(events: readonly CoreEvent[]): PathEdits[] {
  const ok = new Set(
    events.flatMap(e => (e.type === 'tool.finished' && e.ok ? [e.callId] : [])),
  );

  const out: PathEdits[] = [];

  for (const e of events) {
    if (e.type === 'tool.finished' && e.fileEdits?.length) {
      for (const fe of e.fileEdits) {
        if (fe.kind === 'write') {
          out.push({path: fe.path, edits: [{kind: 'write'}]});
        } else if (fe.oldString) {
          out.push({
            path: fe.path,
            edits: [
              {
                kind: 'edit',
                old: fe.oldString,
                new: fe.newString,
                all: fe.replaceAll === true,
              },
            ],
          });
        }
      }

      continue;
    }

    if (e.type !== 'tool.started' || !ok.has(e.callId)) continue;
    const input = e.input as Record<string, unknown> | null;
    if (!input || typeof input !== 'object' || typeof input.path !== 'string')
      continue;
    const edits: Edit[] = [];
    if (e.tool === 'write_file') edits.push({kind: 'write'});
    else if (e.tool === 'edit_file') pushEdit(edits, input);
    else if (e.tool === 'multi_edit' && Array.isArray(input.edits))
      for (const x of input.edits) pushEdit(edits, x);
    if (edits.length > 0) out.push({path: input.path, edits});
  }

  return out;
}

/** The edits by absolute path, leaving out paths outside the folders. */
function resolveEdits(
  folders: Folder[],
  edits: PathEdits[],
): Map<string, Edit[]> {
  const byFile = new Map<string, Edit[]>();

  for (const {path, edits: list} of edits) {
    const file = locateFile(folders, path);
    if (!file) continue;
    byFile.set(file.absolute, [...(byFile.get(file.absolute) ?? []), ...list]);
  }

  return byFile;
}

function pushEdit(edits: Edit[], input: unknown): void {
  if (!input || typeof input !== 'object') return;
  const {old_string, new_string, replace_all} = input as Record<
    string,
    unknown
  >;

  if (
    typeof old_string !== 'string' ||
    !old_string ||
    typeof new_string !== 'string'
  )
    return;
  edits.push({
    kind: 'edit',
    old: old_string,
    new: new_string,
    all: replace_all === true,
  });
}

/**
 * The file as it would be with only these edits made to `head`, or null when that can't be worked out: the thread
 * wrote the whole file, or an edit doesn't match because it was made on top of someone else's change. Edits that an
 * earlier commit already took are recognised and skipped, as are ones the thread itself reworked later: when HEAD
 * holds only the later edit's result, the earlier one's text is gone from it.
 */
export function ownVersion(head: string, edits: Edit[]): string | null {
  let text = head;

  for (const [i, e] of edits.entries()) {
    if (e.kind === 'write') return null;
    const count = text.split(e.old).length - 1;
    // Already in: its new text is there, and its old text isn't, or only as part of the new.
    if (text.includes(e.new) && (count === 0 || e.new.includes(e.old)))
      continue;
    const later = edits.slice(i + 1);
    if (correctedIn(text, e, later)) continue;
    if (count === 0 && reworkedLater(e.new, later)) continue;
    if (count === 0 || (count > 1 && !e.all)) return null;
    text = e.all
      ? text.split(e.old).join(e.new)
      : text.replace(e.old, () => e.new);
  }

  return text;
}

/**
 * Whether `text` already holds what this edit wrote as the thread's later edits left it. An addition keeps the line it
 * was put after, so without this it would match there again and be added a second time.
 */
function correctedIn(
  text: string,
  edit: Extract<Edit, {kind: 'edit'}>,
  later: Edit[],
): boolean {
  let written = edit.new;

  for (const l of later) {
    if (l.kind === 'write') return false;
    if (l.old.includes(written)) written = l.new;
    else if (written.includes(l.old))
      written = l.all
        ? written.split(l.old).join(l.new)
        : written.replace(l.old, () => l.new);
    else continue;

    // Back to what it replaced, there's nothing of the edit to find.
    if (
      written !== edit.old &&
      written.includes(edit.old) &&
      text.includes(written)
    )
      return true;
  }

  return false;
}

/** Whether a later edit of the thread's changed the text this edit wrote, so the later one speaks for both. */
function reworkedLater(written: string, later: Edit[]): boolean {
  return later.some(
    l =>
      l.kind === 'edit' && (l.old.includes(written) || written.includes(l.old)),
  );
}

/** A shared file, with what's needed to commit only the thread's part of it. */
interface SharedDetail extends SharedFile {
  /** The file at HEAD, and with only this thread's edits; `own` is null when they can't be told apart. */
  head: string;
  own: string | null;
}

/**
 * The thread's changed files that other threads edited too and that hold changes beyond the thread's own. A file only
 * this thread edited is never shared, even when it differs from the thread's edits, e.g. after the agent ran a
 * formatter, so those changes are committed with it.
 *
 * A shared file is only split when the edits account for all of it: this thread's on top of HEAD, then the other
 * threads' on top of that, must give the file on disk. Anything nobody's edits explain, such as a formatter's changes
 * or edits missing from a thread's history, would otherwise be left out of a commit that then doesn't build, so the
 * whole file is committed instead.
 */
export async function sharedFiles(
  folders: Folder[],
  paths: string[],
  events: readonly CoreEvent[],
  others: OtherThread[],
): Promise<SharedDetail[]> {
  const byOthers = new Map<
    string,
    {threads: {id: string; title: string}[]; edits: Edit[]}
  >();

  for (const t of others) {
    for (const [file, edits] of resolveEdits(folders, t.edits)) {
      const entry = byOthers.get(file) ?? {threads: [], edits: []};
      entry.threads.push({id: t.id, title: t.title});
      entry.edits.push(...edits);
      byOthers.set(file, entry);
    }
  }

  if (byOthers.size === 0) return [];
  const mine = threadEdits(folders, events);
  const candidates: {
    path: string;
    root: string;
    absolute: string;
    theirs: {threads: {id: string; title: string}[]; edits: Edit[]};
  }[] = [];

  for (const path of paths) {
    const file = locateFile(folders, path);
    const theirs = file && byOthers.get(file.absolute);
    // A deleted file has nothing of anyone's left to tell apart.
    if (!file || !theirs || !existsSync(file.absolute)) continue;
    candidates.push({path, root: file.root, absolute: file.absolute, theirs});
  }

  if (candidates.length === 0) return [];
  const heads = await headTexts(candidates);
  const out: SharedDetail[] = [];

  for (const {path, absolute, theirs} of candidates) {
    const head = heads.get(absolute) ?? '';
    const disk = readFileSync(absolute, 'utf8');
    const file = {absolute};
    const own = ownVersion(head, mine.get(file.absolute) ?? []);
    if (own !== null && own === disk) continue;
    const separable = own !== null && ownVersion(own, theirs.edits) === disk;
    out.push({
      path,
      threads: theirs.threads,
      separable,
      head,
      own: separable ? own : null,
    });
  }

  return out;
}

/**
 * The file as it would be with only this thread's edits made to `head`, for showing the thread its own changes when
 * other threads in the checkout edited the same file. Null when nobody else touched it, or when the thread's part
 * can't be told apart (it wrote the whole file, or its edits no longer match), so the caller shows the file on disk.
 */
export interface ResolvedOwnContext {
  mine: Map<string, Edit[]>;
  otherAbsolutes: Set<string>;
}

/** Pre-resolves this thread's edits and sibling threads' touched files once for a batch of `ownFileTextResolved` calls. */
export function resolveOwnContext(
  folders: Folder[],
  events: readonly CoreEvent[],
  others: OtherThread[],
): ResolvedOwnContext {
  const otherAbsolutes = new Set<string>();

  for (const t of others) {
    for (const abs of resolveEdits(folders, t.edits).keys()) {
      otherAbsolutes.add(abs);
    }
  }

  return {
    mine: otherAbsolutes.size > 0 ? threadEdits(folders, events) : new Map(),
    otherAbsolutes,
  };
}

/** Like `ownFileText`, reusing pre-resolved edits across a batch of files in O(1) per file. */
export function ownFileTextResolved(
  absolute: string,
  head: string,
  ctx: ResolvedOwnContext,
): string | null {
  if (!ctx.otherAbsolutes.has(absolute)) return null;
  const edits = ctx.mine.get(absolute);
  if (!edits?.length) return null;

  return ownVersion(head, edits);
}

export function ownFileText(
  folders: Folder[],
  absolute: string,
  head: string,
  events: readonly CoreEvent[],
  others: OtherThread[],
): string | null {
  const touched = others.some(t =>
    resolveEdits(folders, t.edits).has(absolute),
  );

  if (!touched) return null;
  const edits = threadEdits(folders, events).get(absolute);
  if (!edits?.length) return null;

  return ownVersion(head, edits);
}

/** Lines added and removed between two texts, as git counts them. */
export async function textNumstat(
  original: string,
  modified: string,
): Promise<{additions: number; deletions: number; binary?: true}> {
  const dir = tmpdir();
  const a = join(dir, `n8n-werk-${randomUUID()}-a`);
  const b = join(dir, `n8n-werk-${randomUUID()}-b`);
  writeFileSync(a, original);
  writeFileSync(b, modified);

  try {
    // --no-index exits 1 when the files differ; git() then puts the output in the error's message.
    const out = await git(dir, ['diff', '--no-index', '--numstat', a, b]).catch(
      (err: Error) => err.message,
    );

    const [added, removed] = out.split('\t');
    // git counts a binary file's lines as "-".
    if (added === '-') return {additions: 0, deletions: 0, binary: true};

    return {additions: Number(added) || 0, deletions: Number(removed) || 0};
  } finally {
    rmSync(a, {force: true});
    rmSync(b, {force: true});
  }
}

/**
 * Of the thread's uncommitted paths, those holding none of its own changes any more: every edit it made is in HEAD,
 * and another thread edited the file, so what's left is theirs. Other threads are only read when a file qualifies.
 */
export async function othersOnly(
  folders: Folder[],
  paths: string[],
  events: readonly CoreEvent[],
  others: () => OtherThread[] | Promise<OtherThread[]>,
): Promise<Set<string>> {
  const mine = threadEdits(folders, events);
  const files = paths.flatMap(path => {
    const file = locateFile(folders, path);
    const edits = file && mine.get(file.absolute);

    return file && edits?.length && existsSync(file.absolute)
      ? [{path, ...file, edits}]
      : [];
  });

  if (files.length === 0) return new Set();
  const heads = await headTexts(files);
  const candidates: typeof files = [];

  for (const f of files) {
    // A turn of the event loop per file, so thousands of replays don't hold up the host in Electron's main process.
    await nextTurn();
    const head = heads.get(f.absolute);
    if (head !== undefined && ownVersion(head, f.edits) === head)
      candidates.push(f);
  }

  if (candidates.length === 0) return new Set();
  const touched = new Set(
    (await others()).flatMap(t => [...resolveEdits(folders, t.edits).keys()]),
  );

  return new Set(
    candidates.filter(c => touched.has(c.absolute)).map(c => c.path),
  );
}

/**
 * Files' text at HEAD by absolute path, with one git process per folder rather than one per file: a thread can touch
 * thousands of files, and starting git can take 100 ms. A file HEAD doesn't have, or a folder outside git, is left out.
 */
export async function headTexts(
  files: {root: string; absolute: string}[],
): Promise<Map<string, string>> {
  const byRoot = new Map<string, string[]>();

  for (const {root, absolute} of files) {
    const list = byRoot.get(root) ?? [];
    list.push(absolute);
    byRoot.set(root, list);
  }

  const out = new Map<string, string>();

  await Promise.all(
    [...byRoot].map(async ([root, all]) => {
      // cat-file reads one name per line, so a path with a newline in it can't be asked for.
      const absolutes = all.filter(a => !a.includes('\n'));
      const texts = await catFile(
        root,
        absolutes.map(a => `HEAD:./${toRel(root, a)}`),
      ).catch(() => []);

      absolutes.forEach((absolute, i) => {
        const text = texts[i];
        if (typeof text === 'string') out.set(absolute, text);
      });
    }),
  );

  return out;
}

/** A file's text at HEAD and in the index, "" where git has none. */
export async function headAndIndex(
  root: string,
  absolute: string,
): Promise<[string, string]> {
  const rel = toRel(root, absolute);
  const [head, index] = await catFile(root, [`HEAD:./${rel}`, `:./${rel}`]);

  return [head ?? '', index ?? ''];
}

/** The file's versions at HEAD and in the index, named by their hashes; empty when nothing of it is staged. */
export const stagedVersions = (
  root: string,
  absolute: string,
): Promise<string> =>
  git(root, [
    LITERAL,
    'diff',
    '--cached',
    '--raw',
    '--no-abbrev',
    '--no-renames',
    '--',
    toRel(root, absolute),
  ]);

/** A file's text where the branch left `base` and at `head`, "" where git has none, and the commits those are. */
export async function forkAndHead(
  root: string,
  absolute: string,
  base: string,
  head: string,
): Promise<[string, string, string]> {
  const fork = await mergeBase(root, base, head);
  if (!fork) throw new Error(`The branch and ${base} share no history.`);
  const rel = toRel(root, absolute);
  const [before, after] = await catFile(root, [
    `${fork}:./${rel}`,
    `${head}:./${rel}`,
  ]);

  return [before ?? '', after ?? '', `${fork}..${head}`];
}

export interface BranchFileDiffResult {
  original: string;
  modified: string;
  additions: number;
  deletions: number;
  binary?: true;
  /** The commits it's between, to tell apart the diffs of a file whose bytes aren't text. */
  stamp?: string;
}

/**
 * Batched branch diffs per repository root: runs 1 `merge-base`, 1 `cat-file --batch`, and 1 `git diff --numstat -z`
 * per repo instead of 3 git subprocesses + 2 temp files per file.
 */
export async function forkAndHeadBatch(
  files: {root: string; absolute: string}[],
  base: string,
  head = 'HEAD',
): Promise<Map<string, BranchFileDiffResult | {error: string}>> {
  const byRoot = new Map<string, string[]>();

  for (const f of files) {
    const list = byRoot.get(f.root);
    if (list) list.push(f.absolute);
    else byRoot.set(f.root, [f.absolute]);
  }

  const out = new Map<string, BranchFileDiffResult | {error: string}>();

  await Promise.all(
    [...byRoot].map(async ([root, absolutes]) => {
      const unique = [...new Set(absolutes)];

      try {
        const fork = await mergeBase(root, base, head);
        if (!fork) throw new Error(`The branch and ${base} share no history.`);

        // cat-file --batch reads one spec per line; isolate paths with newlines so they can't shift the batch.
        const safeItems: {abs: string; rel: string}[] = [];

        for (const abs of unique) {
          const rel = toRel(root, abs);

          if (/[\r\n]/.test(rel)) {
            out.set(abs, {
              error: `Path contains a newline and cannot be diffed in batch: ${rel}`,
            });
          } else {
            safeItems.push({abs, rel});
          }
        }

        if (safeItems.length === 0) return;

        // Scope numstat to the requested paths first so we never read/UTF-8-decode binary blobs via cat-file.
        const numstatOut = await git(root, [
          LITERAL,
          'diff',
          ...NUMSTAT,
          fork,
          head,
          '--',
          ...safeItems.map(({rel}) => rel),
        ]);

        const statsByRel = new Map<
          string,
          {additions: number; deletions: number; binary?: true}
        >();

        for (const record of numstatOut.split('\0')) {
          const [added, removed, ...rest] = record.split('\t');
          if (!rest.length) continue;
          const rel = rest.join('\t');

          if (added === '-') {
            statsByRel.set(rel, {additions: 0, deletions: 0, binary: true});
          } else {
            statsByRel.set(rel, {
              additions: Number(added) || 0,
              deletions: Number(removed) || 0,
            });
          }
        }

        const stamp = `${fork}..${head}`;
        const textItems: {abs: string; rel: string}[] = [];

        for (const item of safeItems) {
          const stat = statsByRel.get(item.rel);

          if (stat?.binary) {
            out.set(item.abs, {
              original: '',
              modified: '',
              ...stat,
              stamp,
            });
          } else {
            textItems.push(item);
          }
        }

        const specs = textItems.flatMap(({rel}) => [
          `${fork}:./${rel}`,
          `${head}:./${rel}`,
        ]);

        const blobs = await catFile(root, specs);

        for (let i = 0; i < textItems.length; i++) {
          const {abs, rel} = textItems[i]!;
          const original = blobs[i * 2] ?? '';
          const modified = blobs[i * 2 + 1] ?? '';
          const stat = statsByRel.get(rel);

          if (stat) {
            out.set(abs, {original, modified, ...stat, stamp});
          } else if (original === modified) {
            out.set(abs, {original, modified, additions: 0, deletions: 0});
          } else {
            out.set(abs, {
              original,
              modified,
              ...(await textNumstat(original, modified)),
              stamp,
            });
          }
        }
      } catch (err) {
        // One file git can't read (a damaged one, or one a partial clone can't fetch) fails the call for all of them, so
        // each is read alone.
        if (unique.length > 1) {
          const alone = await Promise.all(
            unique.map(absolute =>
              forkAndHeadBatch([{root, absolute}], base, head),
            ),
          );

          for (const [abs, diff] of alone.flatMap(m => [...m]))
            out.set(abs, diff);

          return;
        }

        const error = err instanceof Error ? err.message : String(err);
        for (const abs of unique) out.set(abs, {error});
      }
    }),
  );

  return out;
}

/** Each named file's content from one `git cat-file --batch`, in order; null for a name git has no file for. */
async function catFile(
  root: string,
  names: string[],
): Promise<(string | null)[]> {
  if (names.length === 0) return [];

  const out = await localGitWithInput(
    root,
    ['cat-file', '--batch=%(objecttype) %(objectsize)'],
    names.map(n => `${n}\n`).join(''),
  );

  let at = 0;

  return names.map(() => {
    const end = out.indexOf(10, at);

    if (end === -1) {
      at = out.length;

      return null;
    }

    // "blob 12" then the content and a newline; a name it can't find is echoed back with "missing".
    const header = /^(\w+) (\d+)$/.exec(out.toString('utf8', at, end));
    at = end + 1;
    if (!header) return null;
    const size = Number(header[2]);
    const text = out.toString('utf8', at, at + size);
    at += size + 1;

    return header[1] === 'blob' ? text : null;
  });
}

const toRel = (root: string, absolute: string) =>
  relative(root, absolute).split('\\').join('/');

/** What to commit in each folder, by its root, following `choice` for shared files. */
export function plan(
  folders: Folder[],
  paths: string[],
  shared: SharedDetail[],
  choice: SharedChoice,
): Map<string, Planned[]> {
  const byPath = new Map(shared.map(s => [s.path, s]));
  const byRoot = new Map<string, Planned[]>();

  for (const path of paths) {
    const file = locateFile(folders, path);
    if (!file) continue;
    const s = byPath.get(path);
    if (s && choice === 'skip') continue;
    let content: string | null = null;

    if (s && choice === 'own' && s.own !== null) {
      // Everything left in it is someone else's.
      if (s.own === s.head) continue;
      content = s.own;
    }

    const rel = toRel(file.root, file.absolute);
    byRoot.set(file.root, [
      ...(byRoot.get(file.root) ?? []),
      {path, rel, content},
    ]);
  }

  return byRoot;
}

/**
 * The files of the folders by the top of their repository, and relative to it: folders of one repository share its
 * index, where each one's files have to count as the thread's.
 */
export async function byRepository(
  byRoot: Iterable<[string, Planned[]]>,
): Promise<Map<string, Planned[]>> {
  const byTop = new Map<string, Planned[]>();

  for (const [root, files] of byRoot) {
    const top = (await git(root, ['rev-parse', '--show-toplevel'])).replace(
      /\n$/,
      '',
    );

    const prefix = await folderPrefix(root);
    byTop.set(top, [
      ...(byTop.get(top) ?? []),
      ...files.map(f => ({...f, rel: prefix + f.rel})),
    ]);
  }

  return byTop;
}

/** The folder's place in its repository as git gives it: `packages/app/`, or "" at the top. */
export async function folderPrefix(root: string): Promise<string> {
  // Only the newline goes: a folder's name can start with a space.
  return (await git(root, ['rev-parse', '--show-prefix'])).replace(/\n$/, '');
}

/** The commit HEAD is on, "" before the first one. */
export async function headId(root: string): Promise<string> {
  return (
    await git(root, ['rev-parse', '-q', '--verify', 'HEAD']).catch(() => '')
  ).trim();
}

/**
 * Puts the files into an index: whole ones as they are on disk, deletions included, and partial ones as their own
 * content, with the file's mode.
 */
export async function stage(
  root: string,
  files: Planned[],
  env?: Record<string, string>,
): Promise<void> {
  const whole = files.filter(f => f.content === null).map(f => f.rel);

  if (whole.length) {
    // One path git doesn't know, and that no longer exists, fails the whole call; then go one by one.
    await git(root, [LITERAL, 'add', '-A', '--', ...whole], env).catch(
      async () => {
        for (const rel of whole)
          await git(root, [LITERAL, 'add', '-A', '--', rel], env).catch(
            () => undefined,
          );
      },
    );
  }

  // Unlike every other command here, `--cacheinfo` takes paths from the top of the repository.
  const prefix = files.some(f => f.content !== null)
    ? await folderPrefix(root)
    : '';

  for (const f of files) {
    if (f.content === null) continue;
    const blob = localGit.tempPath(root);
    await localGit.writeFile(blob, f.content);

    try {
      const sha = (
        await git(root, ['hash-object', '-w', `--path=${f.rel}`, blob])
      ).trim();

      const known = (
        await git(root, [LITERAL, 'ls-files', '-s', '--', f.rel], env)
      ).split(' ')[0];

      const mode =
        known ||
        (statSync(join(root, f.rel)).mode & 0o111 ? '100755' : '100644');

      await git(
        root,
        [
          'update-index',
          '--add',
          '--cacheinfo',
          `${mode},${sha},${prefix}${f.rel}`,
        ],
        env,
      );
    } finally {
      await localGit.remove(blob).catch(() => {});
    }
  }
}

/**
 * The names in `git status --porcelain -z` output, relative to the top of the repository. A rename or copy gives its new
 * name and then its old, which comes in a field of its own. With -z nothing is quoted, so names with spaces, quotes or
 * non-ASCII characters come through as they are.
 */
export function porcelainNames(out: string): string[] {
  const names: string[] = [];
  const fields = out.split('\0');

  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]!;
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    names.push(entry.slice(3));
    if (status.includes('R') || status.includes('C'))
      names.push(fields[++i] ?? '');
  }

  return names.filter(Boolean);
}

/** Whether a merge has started in the repository and isn't committed yet. */
async function merging(root: string): Promise<boolean> {
  return Boolean(
    await git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).catch(
      () => '',
    ),
  );
}

/**
 * Commits an index made for `base`. Returns false, with nothing done, when HEAD is on another commit by now: an agent
 * or a terminal committed without the lock, and this commit would take its changes out again. Once git has started it
 * refuses by itself when HEAD moves, e.g. while the hooks run, so the check and git's start share one slot: waiting for
 * a second one would leave time for another commit.
 */
function commitOn(
  root: string,
  base: string,
  message: string,
  env: Record<string, string>,
): Promise<boolean> {
  return withOneGitSlot(async () => {
    if ((await headId(root)) !== base) return false;
    await git(root, ['commit', '-q', '-m', message], env);

    return true;
  });
}

/** How long another git process may hold the index before the app gives up on it. */
const INDEX_LOCK_WAIT_MS = 2_000;

/**
 * Brings the index up to a commit that was made from a copy of it. Left as it was, it has the files from before the
 * commit, and the next `git commit` would put them back.
 */
async function catchUpIndex(root: string, rels: string[]): Promise<void> {
  const deadline = Date.now() + INDEX_LOCK_WAIT_MS;

  for (;;) {
    try {
      await git(root, [LITERAL, 'reset', '-q', '--', ...rels]);

      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);

      if (!message.includes('index.lock') || Date.now() > deadline)
        throw new Error(
          `The commit was made, but git still has the version from before it staged, which the next git commit would put back. Run "git reset" to clear that. Git said: ${message}`,
        );
      await wait(100);
    }
  }
}

/**
 * Commits the files in a scratch index that starts from HEAD, so whatever else is staged stays out and partial files
 * commit just their own part. Hooks run as usual. Afterwards the real index catches up for those files, leaving
 * anything of other threads' in them unstaged. Returns false when there was nothing to commit, and null, with nothing
 * done, when HEAD is no longer `base`, the commit the files were planned on.
 */
export async function commitFiles(
  root: string,
  files: Planned[],
  message: string,
  base: string,
): Promise<boolean | null> {
  const index = localGit.tempPath(root);
  const env = {GIT_INDEX_FILE: index};

  try {
    const head = (
      await git(root, ['rev-parse', '-q', '--verify', 'HEAD^{tree}']).catch(
        () => '',
      )
    ).trim();

    await git(
      root,
      head ? ['read-tree', 'HEAD'] : ['read-tree', '--empty'],
      env,
    );

    await stage(root, files, env);
    const tree = (await git(root, ['write-tree'], env)).trim();
    if (tree === head) return false;

    // As `git commit -- <paths>` refuses to: the merge would be recorded as done without the rest of what it brought.
    if (await merging(root))
      throw new Error(
        'The repository is in the middle of a merge. Finish the merge instead, so it keeps all of its changes.',
      );

    if (!(await commitOn(root, base, message, env))) return null;
  } finally {
    await localGit.remove(index);
  }

  await catchUpIndex(
    root,
    files.map(f => f.rel),
  );

  return true;
}

/**
 * Puts files back as they are at HEAD, and deletes the ones HEAD lacks. `rels` are relative to the folder, and must be
 * files git lists as changed, so nothing ignored is ever deleted.
 */
export async function discardFiles(
  root: string,
  rels: string[],
): Promise<void> {
  // ls-tree takes and prints paths relative to the folder, like `rels`. No HEAD yet means none are tracked.
  const tracked = (
    await git(root, [
      LITERAL,
      'ls-tree',
      '-r',
      '-z',
      '--name-only',
      'HEAD',
      '--',
      ...rels,
    ]).catch(() => '')
  )
    .split('\0')
    .filter(Boolean);

  const known = new Set(tracked);
  const fresh = rels.filter(rel => !known.has(rel));
  if (tracked.length)
    await git(root, [LITERAL, 'checkout', 'HEAD', '--', ...tracked]);
  if (fresh.length === 0) return;
  await git(root, [
    LITERAL,
    'rm',
    '--cached',
    '-q',
    '--ignore-unmatch',
    '--',
    ...fresh,
  ]);

  for (const rel of fresh) rmSync(join(root, rel), {force: true});
}

/**
 * Throws away only what isn't staged: files go back to their staged version, and genuinely untracked files (absent from
 * both the index and HEAD) are deleted. Files tracked in HEAD and staged for removal (`git rm --cached`) stay on disk.
 * `rels` as for {@link discardFiles}.
 */
export async function discardUnstaged(
  root: string,
  rels: string[],
): Promise<void> {
  if (rels.length === 0) return;

  const indexed = new Set(
    (await git(root, [LITERAL, 'ls-files', '-z', '--', ...rels]))
      .split('\0')
      .filter(Boolean),
  );

  const kept = rels.filter(rel => indexed.has(rel));
  if (kept.length) await git(root, [LITERAL, 'checkout', '--', ...kept]);

  const unindexed = rels.filter(rel => !indexed.has(rel));
  if (unindexed.length === 0) return;

  const trackedInHead = new Set(
    (
      await git(root, [
        LITERAL,
        'ls-tree',
        '-r',
        '-z',
        '--name-only',
        'HEAD',
        '--',
        ...unindexed,
      ]).catch(() => '')
    )
      .split('\0')
      .filter(Boolean),
  );

  for (const rel of unindexed)
    if (!trackedInHead.has(rel)) rmSync(join(root, rel), {force: true});
}

/**
 * Commits what's staged under the folder. When the folder is part of a larger repository, the commit is made from a
 * copy of the index with everything outside the folder put back as HEAD has it, so what's staged elsewhere, which the
 * folder's lists don't show, stays staged and out of the commit.
 */
export async function commitStagedIn(
  root: string,
  message: string,
): Promise<void> {
  const prefix = await folderPrefix(root);
  if (!prefix) return void (await git(root, ['commit', '-q', '-m', message]));

  // A merge committed from here would be recorded as done while leaving out what it brought outside the folder.
  if (await merging(root))
    throw new Error(
      "The repository is in the middle of a merge. Commit it from the repository's top folder, so the merge keeps its changes outside this one.",
    );

  const real = (
    await git(root, [
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'index',
    ])
  ).trim();

  const index = localGit.tempPath(root);
  const env = {GIT_INDEX_FILE: index};
  const outside = [':(top)', ':(exclude).'];
  const base = await headId(root);
  await localGit.copyFile(real, index);

  try {
    await git(
      root,
      base
        ? ['reset', '-q', '--', ...outside]
        : // Forced past the check for a file edited again since it was staged: only the copy loses it.
          [
            'rm',
            '--cached',
            '-r',
            '-f',
            '-q',
            '--ignore-unmatch',
            '--',
            ...outside,
          ],
      env,
    );

    // What's about to be committed, to find what a pre-commit hook stages on its way in.
    const planned = (
      await git(root, ['write-tree'], env).catch(() => '')
    ).trim();

    if (!(await commitOn(root, base, message, env)))
      return commitStagedIn(root, message);
    if (planned) await takeHookChanges(root, planned);
  } finally {
    await localGit.remove(index);
  }
}

/**
 * A pre-commit hook's fixes are staged in the copy the commit was made from. The real index takes them too, wherever it
 * still holds what was planned, so the next commit doesn't undo them; a different version staged there stays.
 */
async function takeHookChanges(root: string, planned: string): Promise<void> {
  const top = (await git(root, ['rev-parse', '--show-toplevel'])).trim();
  const names = (out: string) => out.split('\0').filter(Boolean);
  const changed = names(
    await git(top, [
      'diff-tree',
      '-r',
      '-z',
      '--name-only',
      '--no-renames',
      planned,
      'HEAD',
    ]),
  );

  if (changed.length === 0) return;
  const otherwise = new Set(
    names(
      await git(top, [
        LITERAL,
        'diff-index',
        '--cached',
        '-z',
        '--name-only',
        '--no-renames',
        planned,
        '--',
        ...changed,
      ]),
    ),
  );

  const take = changed.filter(p => !otherwise.has(p));
  if (take.length) await catchUpIndex(top, take);
}

/** The files' names relative to the top of the repository, mapped to their paths as the agent wrote them. */
async function topNames(
  root: string,
  files: Planned[],
): Promise<Map<string, string>> {
  const prefix = await folderPrefix(root);

  return new Map(files.map(f => [prefix + f.rel, f.path]));
}

/**
 * What's staged in the folder's repository besides these files, relative to its top. A plain `git commit` by the agent
 * would take it too.
 */
export async function otherStaged(
  root: string,
  files: Planned[],
): Promise<string[]> {
  const ours = await topNames(root, files);

  return (await stagedNames(root)).filter(name => !ours.has(name));
}

/**
 * Stages the files in the real index for the agent to commit, and returns what ended up staged: the files' paths as the
 * agent wrote them, then anything else that was staged already, which `others` either keeps for the commit or unstages.
 */
export async function stageFiles(
  root: string,
  files: Planned[],
  others: 'include' | 'unstage' = 'include',
): Promise<string[]> {
  const ours = await topNames(root, files);
  const extra = await otherStaged(root, files);

  if (others === 'unstage' && extra.length) {
    const specs = extra.map(name => `:(top,literal)${name}`);
    const hasHead = Boolean(
      await git(root, ['rev-parse', '-q', '--verify', 'HEAD']).catch(() => ''),
    );

    // Only the index changes; the files on disk keep their changes.
    await git(
      root,
      hasHead
        ? ['reset', '-q', '--', ...specs]
        : ['rm', '--cached', '-q', '--', ...specs],
    );
  }

  await stage(root, files);

  return (await stagedNames(root)).flatMap(name => {
    const path = ours.get(name);
    if (path) return [path];

    return others === 'include' ? [name] : [];
  });
}

/** Staged files, relative to the top of the repository. */
async function stagedNames(root: string): Promise<string[]> {
  // Before the first commit there's no HEAD to compare with; everything in the index is staged.
  const args = (await git(root, ['rev-parse', '-q', '--verify', 'HEAD']).catch(
    () => '',
  ))
    ? ['diff', '--cached', '--name-only', '--no-renames', '-z']
    : ['ls-files', '--full-name', '-z'];

  return (await git(root, args).catch(() => '')).split('\0').filter(Boolean);
}

/** A `git diff --name-status` letter's status: added (staged, or intent-to-add when unstaged), deleted, or else modified. */
const LETTER_STATUS = {A: 'new', D: 'deleted'} as const;

/** The files `git diff <args>` changes under the folder, by path relative to it, with their lines (null for a binary file). */
async function changedFiles(
  root: string,
  args: string[],
): Promise<
  {
    rel: string;
    status: 'new' | 'modified' | 'deleted';
    lines: LineCount | null;
  }[]
> {
  const [changed, counts] = await Promise.all([
    git(root, [
      'diff',
      ...args,
      '--name-status',
      '--no-renames',
      '-z',
      '--relative',
      '--',
    ]),
    git(root, ['diff', ...args, ...NUMSTAT, '--']).then(numstat),
  ]);

  const fields = changed.split('\0').filter(Boolean);
  const out: Awaited<ReturnType<typeof changedFiles>> = [];

  // Name-status prints a letter, then the path.
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [letter, rel] = fields.slice(i, i + 2) as [
      keyof typeof LETTER_STATUS,
      string,
    ];

    out.push({
      rel,
      status: LETTER_STATUS[letter] ?? 'modified',
      lines: counts.get(rel) ?? null,
    });
  }

  return out;
}

/** What's staged in the folder's real index, by path relative to the folder: whether each file has unstaged changes too, and its staged lines. */
export async function indexedFiles(root: string): Promise<
  {
    rel: string;
    status: 'new' | 'modified' | 'deleted';
    partial: boolean;
    lines: LineCount | null;
  }[]
> {
  const staged = await changedFiles(root, ['--cached']);
  if (!staged.length) return [];

  const unstaged = await git(root, ['diff', '--name-only', '-z', '--relative']);
  const partial = new Set(unstaged.split('\0').filter(Boolean));

  return staged.map(f => ({...f, partial: partial.has(f.rel)}));
}

/** The folder's changes git hasn't staged, by path relative to the folder, with their lines: edited, deleted and untracked files, gitignored ones left out. */
export async function workingFiles(root: string): Promise<
  {
    rel: string;
    status: 'new' | 'modified' | 'deleted';
    lines: LineCount | null;
  }[]
> {
  const [out, untracked] = await Promise.all([
    changedFiles(root, []),
    untrackedFiles(root),
  ]);

  const added = await untrackedLines(root, untracked);
  untracked.forEach((rel, i) =>
    out.push({
      rel,
      status: 'new',
      lines: added[i] == null ? null : {additions: added[i], deletions: 0},
    }),
  );

  return out;
}

/** `git diff` arguments for per-file line counts under the folder, named relative to it. */
const NUMSTAT = ['--numstat', '--no-renames', '-z', '--relative'];

/** Line counts by path from `git diff --numstat -z --no-renames`; binary files, counted as `-`, are left out. */
function numstat(out: string): Map<string, LineCount> {
  const counts = new Map<string, LineCount>();

  for (const record of out.split('\0')) {
    const [added, removed, ...path] = record.split('\t');
    if (path.length && added !== '-')
      counts.set(path.join('\t'), {
        additions: Number(added),
        deletions: Number(removed),
      });
  }

  return counts;
}

/** The folder's untracked files, gitignored ones left out, relative to it. */
async function untrackedFiles(root: string): Promise<string[]> {
  const out = await git(root, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
  ]);

  return out.split('\0').filter(Boolean);
}

/** Bigger untracked files aren't read to count their lines. */
const MAX_COUNTED_BYTES = 2 * 1024 * 1024;

/**
 * The lines in each of these untracked files, counted like git would add them: null for a binary file, a folder, or
 * one too big to read.
 */
const UNTRACKED_CACHE_MAX = 8192;
const untrackedLineCache = new Map<
  string,
  {
    ino: number;
    size: number;
    mtimeMs: number;
    ctimeMs: number;
    lines: number | null;
  }
>();

function untrackedLines(root: string, rels: string[]) {
  return mapLimit(rels, 8, async rel => {
    try {
      const file = join(root, rel);
      const info = await lstat(file);
      // git diffs a symlink as one line: its target.
      if (info.isSymbolicLink()) return 1;
      if (!info.isFile() || info.size > MAX_COUNTED_BYTES) return null;

      const hit = untrackedLineCache.get(file);

      if (
        hit &&
        hit.ino === info.ino &&
        hit.size === info.size &&
        hit.mtimeMs === info.mtimeMs &&
        hit.ctimeMs === info.ctimeMs
      ) {
        untrackedLineCache.delete(file);
        untrackedLineCache.set(file, hit);

        return hit.lines;
      }

      const text = await readFile(file);
      // git's own test for binary: a NUL byte near the start.
      let result: number | null;

      if (text.subarray(0, 8000).includes(0)) {
        result = null;
      } else {
        let lines = 0;
        for (let i = text.indexOf(10); i !== -1; i = text.indexOf(10, i + 1))
          lines++;
        // A last line without a newline still counts.
        result = text.length && text.at(-1) !== 10 ? lines + 1 : lines;
      }

      untrackedLineCache.delete(file);
      untrackedLineCache.set(file, {
        ino: info.ino,
        size: info.size,
        mtimeMs: info.mtimeMs,
        ctimeMs: info.ctimeMs,
        lines: result,
      });

      if (untrackedLineCache.size > UNTRACKED_CACHE_MAX) {
        const oldest = untrackedLineCache.keys().next().value;
        if (oldest !== undefined) untrackedLineCache.delete(oldest);
      }

      return result;
    } catch {
      return null; // Gone since git listed it.
    }
  });
}

/**
 * Lines added and removed on the branch since it left `base`, including changes not committed yet and untracked
 * files, under the folder. Null when the branch and `base` share no history.
 */
export async function branchLines(
  root: string,
  base: string,
  knownFork?: string,
): Promise<LineCount | null> {
  const fork =
    knownFork === undefined ? await mergeBase(root, base) : knownFork;

  if (!fork) return null;

  const [diff, untracked] = await Promise.all([
    git(root, ['diff', '--numstat', '-M', '--relative', fork, '--']),
    untrackedFiles(root),
  ]);

  // Without -z each line is `added<TAB>removed<TAB>path`, with `-` for binary files.
  const total = {additions: 0, deletions: 0};

  for (const line of diff.split('\n')) {
    const [added, removed] = line.split('\t');
    total.additions += Number(added) || 0;
    total.deletions += Number(removed) || 0;
  }

  for (const n of await untrackedLines(root, untracked))
    total.additions += n ?? 0;

  return total;
}

/** The commit where the branch (at `head`, HEAD unless given) left `base`; "" when they share no history. */
export async function mergeBase(
  root: string,
  base: string,
  head = 'HEAD',
): Promise<string> {
  return (await git(root, ['merge-base', base, head]).catch(() => '')).trim();
}

/** The files committed on the branch since it left `base`, under the folder, with their lines; none when they share no history. */
export async function branchFiles(
  root: string,
  base: string,
  knownFork?: string,
) {
  const fork =
    knownFork === undefined ? await mergeBase(root, base) : knownFork;

  return fork ? changedFiles(root, [fork, 'HEAD']) : [];
}

/** Takes files out of the index, whether or not there is a HEAD yet; the files on disk keep their changes. */
export async function unstageFiles(
  root: string,
  rels: string[],
): Promise<void> {
  const hasHead = Boolean(
    await git(root, ['rev-parse', '-q', '--verify', 'HEAD']).catch(() => ''),
  );

  await git(
    root,
    hasHead
      ? [LITERAL, 'reset', '-q', '--', ...rels]
      : [LITERAL, 'rm', '--cached', '-q', '--ignore-unmatch', '--', ...rels],
  );
}
