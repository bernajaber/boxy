import {
  type FSWatcher,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';

import {loopHome} from '@n8n-werk/mcp';
import type {KeymapOp, UserKeymap} from '@n8n-werk/protocol/host-api/ipc';
import {DEFAULT_KEYMAP} from '@n8n-werk/protocol/host-api/vim-keymap';
import {z} from 'zod';

import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';
import {requireDesktop} from '../env';
import {parseJsonc} from '../jsonc';

type KeymapDeps = Pick<AppContext, 'env' | 'events'>;

const FILE = 'keymap.json';
/** Beside the keymap, for the editor's completion of its fields and commands. */
const SCHEMA_FILE = 'keymap.schema.json';
/** In the schema the app writes: one without it was written by someone else, and is theirs to keep. */
const SCHEMA_NOTE =
  'Written by n8n Loop, and again whenever its commands change. Changes made here are lost.';

/** Bigger files are skipped: a keymap is a page of keys. */
const MAX_BYTES = 64 * 1024;
const MAX_OPS = 1000;
const MAX_TEXT = 200;

/**
 * The folder the keymap lives in, where an editor's config would: `$XDG_CONFIG_HOME/boxy`, or `~/.config/boxy`.
 * `N8N_LOOP_CONFIG_HOME` moves it. A home moved with `N8N_WERK_HOME` (or the older `N8N_LOOP_HOME`, `ROKURA_HOME`: tests,
 * werkctl, the dev build's own) takes the keymap with it, so a run kept apart from the user's files never reads or writes
 * theirs.
 */
export function keymapDir(env: NodeJS.ProcessEnv = process.env): string {
  const set = env.N8N_LOOP_CONFIG_HOME?.trim();
  if (set) return set;
  if (env.N8N_WERK_HOME || env.N8N_LOOP_HOME || env.ROKURA_HOME)
    return loopHome();
  const config = env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config');

  return join(config, 'boxy');
}

const keymapFile = (): string => join(keymapDir(), FILE);

/** Keys (`Space p`, `C-d`) or a command's name: a few words, never blank. */
const text = z
  .string()
  .max(MAX_TEXT)
  .refine(value => value.trim() !== '', 'Empty');

const command = text.meta({
  description:
    'A command of Vim-style navigation, or one a mod adds: "mod:<mod>/<command>", by their ids.',
  examples: Object.keys(DEFAULT_KEYMAP),
});

/** A part of the file: the whole of it, or what applies on one platform only. */
const Section = z.strictObject({
  map: z
    .record(
      text,
      z.union([command, z.array(command)], {
        error: 'Expected a command, or a list of commands',
      }),
    )
    .optional()
    .meta({
      description:
        'Keys given to a command: {"Space p": "palette.open"}. They stop running what they ran there before. Written as here or as in Vim: "C-n" or "<C-n>", "Space f f" or "<leader>ff", "g t" or "gt".',
    }),
  unmap: z
    .array(
      z.union([text, z.strictObject({keys: text, command})], {
        error: 'Expected keys, or {"keys": ..., "command": ...}',
      }),
    )
    .optional()
    .meta({
      description:
        'Keys taken away: from every command, "H", or from one, {"keys": "o", "command": "mode.insert"}.',
    }),
});

type Section = z.infer<typeof Section>;

/**
 * `keymap.json`: keys given to commands and taken from them, then what's given and taken on this platform only. Each
 * part takes keys away before it gives them, so a key can be freed and given again in one part.
 */
const KeymapFile = Section.extend({
  $schema: z.string().optional(),
  platforms: z
    .strictObject({
      darwin: Section.optional(),
      linux: Section.optional(),
      win32: Section.optional(),
    })
    .optional()
    .meta({description: 'Keys that apply on one platform, after the rest.'}),
});

/** Keys as the window reads them: key names with one space between. */
const tidy = (value: string): string => value.trim().replace(/\s+/g, ' ');

function sectionOps({map = {}, unmap = []}: Section): KeymapOp[] {
  return [
    ...unmap.map((item): KeymapOp =>
      typeof item === 'string'
        ? {op: 'unmap', keys: tidy(item)}
        : {op: 'unmap', keys: tidy(item.keys), command: tidy(item.command)},
    ),
    ...Object.entries(map).flatMap(([keys, to]) =>
      [to].flat().map((id): KeymapOp => ({
        op: 'map',
        keys: tidy(keys),
        command: tidy(id),
      })),
    ),
  ];
}

/** Where in the file something is, as it's written in JavaScript: `map["Space p"]`, `unmap[0].command`. */
const pathText = (path: readonly PropertyKey[]): string =>
  path
    .map((key, i) => {
      if (typeof key === 'number') return `[${key}]`;
      const name = String(key);

      return /^[A-Za-z_$][\w$]*$/.test(name)
        ? `${i > 0 ? '.' : ''}${name}`
        : `[${JSON.stringify(name)}]`;
    })
    .join('');

/**
 * What's wrong, and where. In a choice of shapes, it's what's wrong with the one the value has (an object in `unmap`
 * is told its unknown field), rather than that it's none of them.
 */
function issueText(issue: z.core.$ZodIssue, at: PropertyKey[] = []): string {
  const path = [...at, ...issue.path];

  if (issue.code === 'invalid_union') {
    const meant = issue.errors.find(
      issues =>
        !issues.some(i => i.code === 'invalid_type' && i.path.length === 0),
    );

    // A misspelt field (`cmd`) says so, rather than that the field it meant is missing.
    const first =
      meant?.find(i => i.code === 'unrecognized_keys') ?? meant?.[0];

    if (first) return issueText(first, path);
  }

  // Keys in `map` that are wrong say what's wrong with them, not only that they are.
  if (issue.code === 'invalid_key' && issue.issues[0])
    return issueText(issue.issues[0], path);

  return path.length > 0
    ? `${pathText(path)}: ${issue.message}`
    : issue.message;
}

/**
 * The keys a `keymap.json` asks for, in the order they apply: its own, then its `platforms` part for `platform`. A
 * file with anything wrong changes no keys (comments and trailing commas are fine), so half a keymap is never the one in use. Commands aren't checked here:
 * the window knows them, and says which it doesn't.
 */
export function parseKeymap(
  source: string,
  platform: string = process.platform,
): Pick<UserKeymap, 'ops' | 'error'> {
  let json: unknown;

  try {
    json = parseJsonc(source);
  } catch (err) {
    return {ops: [], error: err instanceof Error ? err.message : String(err)};
  }

  const file = KeymapFile.safeParse(json);

  if (!file.success) {
    const [first, ...more] = file.error.issues;
    const error = first ? issueText(first) : file.error.message;

    return {
      ops: [],
      error: more.length > 0 ? `${error} (and ${more.length} more)` : error,
    };
  }

  const own = Object.entries(file.data.platforms ?? {}).find(
    ([name]) => name === platform,
  )?.[1];

  const ops = [...sectionOps(file.data), ...(own ? sectionOps(own) : [])];
  if (ops.length > MAX_OPS)
    return {ops: [], error: `More than ${MAX_OPS} keys given or taken away`};

  return {ops};
}

/**
 * A regular file's text, or null when it's over `MAX_BYTES`. Never more than that is read, however it grows meanwhile;
 * and what isn't a file (a pipe, a device a link points to) is refused before it's opened, so it can't hold the host.
 */
function readSmallFile(path: string): string | null {
  if (!statSync(path).isFile()) throw new Error(`${FILE} is not a file`);
  const fd = openSync(path, 'r');

  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${FILE} is not a file`);
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;

    while (length < buffer.length) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      if (n === 0) break;
      length += n;
    }

    return length > MAX_BYTES ? null : buffer.toString('utf8', 0, length);
  } finally {
    closeSync(fd);
  }
}

/** The user's keymap as it is on disk now; no keys when there's no file. */
export function readKeymap(path: string = keymapFile()): UserKeymap {
  if (!existsSync(path)) return {path, ops: []};

  try {
    const source = readSmallFile(path);
    if (source === null)
      return {path, ops: [], error: `${FILE} is over ${MAX_BYTES / 1024} KB`};

    return {path, ...parseKeymap(source)};
  } catch (err) {
    return {
      path,
      ops: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** What a new keymap starts as: no keys changed, and the schema named so the editor completes the rest. */
const STARTER = `${JSON.stringify({$schema: `./${SCHEMA_FILE}`, map: {}, unmap: []}, null, 2)}\n`;

/** The schema of this version of the app, its commands named for completion. */
const schemaText = (): string =>
  `${JSON.stringify({$comment: SCHEMA_NOTE, ...z.toJSONSchema(KeymapFile, {io: 'input'})}, null, 2)}\n`;

/** The schema there now: null when there's none, empty when it isn't a plain file (a link is someone's, kept). */
function schemaThere(schemaFile: string): string | null {
  try {
    return lstatSync(schemaFile).isFile()
      ? readFileSync(schemaFile, 'utf8')
      : '';
  } catch {
    return null;
  }
}

/**
 * Puts a starter keymap where it's looked for when there's none, and the schema beside it. A keymap that's there is
 * the user's, and never written over; so is a schema the app didn't write. The schema is written whole, then moved
 * into place, so a half-written one is never left to be taken for the user's.
 */
function ensureKeymap(file: string): void {
  mkdirSync(dirname(file), {recursive: true});
  if (!existsSync(file)) writeFileSync(file, STARTER, {flag: 'wx'});

  const schemaFile = join(dirname(file), SCHEMA_FILE);
  const ours = schemaText();
  const there = schemaThere(schemaFile);

  if (there === null || (there !== ours && there.includes(SCHEMA_NOTE))) {
    const next = `${schemaFile}.${process.pid}.tmp`;
    writeFileSync(next, ours);
    renameSync(next, schemaFile);
  }
}

export function keymapHandlers(
  ctx: KeymapDeps,
): Pick<Handlers, 'keymap' | 'openKeymap'> {
  let watcher: FSWatcher | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  // Watched from the first time anyone asks, so the keys change as the file is saved. The folder rather than the
  // file: an editor that saves by writing a new file over the old one would leave a watch on the old one behind.
  const watchKeymap = (file: string) => {
    const dir = dirname(file);

    // A folder thrown away takes its watch with it: the next read watches the one made in its place.
    if (watcher && !existsSync(dir)) {
      watcher.close();
      watcher = undefined;
    }

    if (watcher || !existsSync(dir)) return;

    try {
      watcher = watch(dir, (_event, name) => {
        if (name && name !== FILE) return;
        clearTimeout(timer);
        timer = setTimeout(() => ctx.events.push('keymapChanged', null), 100);
      });

      watcher.on('error', () => {
        watcher?.close();
        watcher = undefined;
      });

      watcher.unref();
    } catch {
      watcher = undefined;
    }
  };

  return {
    async keymap() {
      // A host that serves others has no user at its keyboard, and reads nobody's file.
      if (ctx.env.cloudOnly) return {path: '', ops: []};
      const file = keymapFile();
      // Only read: with no file there are no keys of the user's, and nothing is made until they open it.
      watchKeymap(file);

      return readKeymap(file);
    },
    async openKeymap() {
      const desktop = requireDesktop(ctx.env);
      const file = keymapFile();
      ensureKeymap(file);
      watchKeymap(file);
      // Nothing on this computer opens a .json file: show where it is instead, to open with whatever they write in.
      if (await desktop.openPath(file)) desktop.showItemInFolder(file);
    },
  };
}
