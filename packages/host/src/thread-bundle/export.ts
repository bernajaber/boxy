import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {dirname, join, relative, sep} from 'node:path';
import {gunzipSync} from 'node:zlib';

import type {Catalog} from '@n8n-werk/core';
import type {McpView, MemoryEntry, MemoryStore} from '@n8n-werk/protocol';
import {
  BUNDLE_FORMAT,
  type BundleApp,
  BundleManifest,
  type BundleRepo,
  type ThreadExportSummary,
} from '@n8n-werk/protocol/host-api/thread-bundle';
import type {ThreadContext} from '@n8n-werk/protocol/host-api/types';

import {
  PREVIEW_MANIFEST_NAME,
  readCasAssetByHash,
  readPreviewManifest,
} from '../canvas/preview-cas';
import {threadPagesRoot} from '../canvas/preview-files';
import {readJsonFile} from '../stores/json-file';
import type {SettingsStore} from '../stores/settings-store';
import type {WorkspaceStore} from '../stores/workspace-store';
import {Pace, prettyJsonBytes} from './pace';
import {bundleRuntime} from './runtime';
import {Scrubber} from './scrub';
import {type BundleFiles, writeZipAsync, zipSize} from './zip';

export interface ExportDeps {
  store: WorkspaceStore;
  settings: SettingsStore;
  catalog: Catalog;
  mcp: Pick<McpView, 'servers'>;
  runSecrets?: readonly string[];
  memory: Pick<MemoryStore, 'get'>;
  homeDir: string;
  dataDir: string;
  app: BundleApp;
  /** What the thread's Context page shows; may throw, e.g. when an MCP server is down. */
  context: () => Promise<ThreadContext>;
  /** Where a folder's repository stands, or null when it isn't one. */
  repo: (dir: string) => Promise<{
    branch: string | null;
    commit: string | null;
    remote?: string | null;
  } | null>;
}

/** A bundle ready to save, held while the user reviews it; `finishExport` adds their note and zips it. */
export interface PreparedExport {
  files: BundleFiles;
  manifest: BundleManifest;
  scrub: Scrubber;
  summary: Omit<ThreadExportSummary, 'token'>;
}

/** Folders a preview build leaves that are big and never part of what the thread made. */
const SKIP_DIRS = new Set(['node_modules', '.git', '.cache']);

const MEMORY_ID =
  /\bm_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g;

/**
 * The whole thread as one `.loopthread` zip, cleaned (see `Scrubber`), and what's in it for the user to review. Anything
 * that can't be read is left out and listed in the manifest's `missing`; only an unknown thread fails.
 */
export async function buildThreadExport(
  deps: ExportDeps,
  threadId: string,
): Promise<PreparedExport> {
  const {store} = deps;
  const meta = store.thread(threadId);
  if (!meta) throw new Error('Thread not found.');
  const project = store.workspace(meta.workspaceId);
  const mounts = store.mounts(meta.workspaceId, threadId).map(m => m.path);
  const sourceFolders =
    project?.sources.flatMap(s => (s.kind === 'folder' ? [s.path] : [])) ?? [];

  const projects = [...new Set([...mounts, ...sourceFolders])];
  // A long thread is tens of megabytes of JSON to clean and write, all in the main process, so it's done in slices.
  const pace = new Pace();
  const src = await store.threadSources(threadId);
  const scrub = new Scrubber(
    {home: deps.homeDir, projects, thread: src.attachments},
    [...(deps.runSecrets ?? []), ...deps.settings.secretValues()],
  );

  // The slow lookups start now and run while the files are read.
  const contextP = deps.context().then(
    value => ({ok: true as const, value}),
    (err: Error) => ({ok: false as const, err}),
  );

  const reposP = Promise.all(
    projects.map((dir, i) =>
      deps
        .repo(dir)
        .catch(() => null)
        .then((state): BundleRepo => ({
          folder: i === 0 ? '$project' : `$project${i + 1}`,
          branch: state?.branch ?? null,
          commit: state?.commit ?? null,
          ...(state?.remote ? {remote: state.remote} : {}),
        })),
    ),
  );

  const files: BundleFiles = new Map();
  const parts = new Map<string, number>();
  const missing: string[] = [];
  const encoder = new TextEncoder();
  // Reading a long thread's file is a slice of its own.
  await pace.due();

  const add = (path: string, bytes: Uint8Array, part: string) => {
    files.set(path, bytes);
    parts.set(part, (parts.get(part) ?? 0) + bytes.byteLength);
  };

  const addJson = async (path: string, value: unknown, part: string) =>
    add(
      path,
      await prettyJsonBytes(await scrub.jsonPaced(value, path, pace), pace),
      part,
    );

  // The conversation, and a running turn's progress as it's been written so far.
  await addJson('thread.json', src.saved, 'Conversation');
  const running = src.journal.length > 0;

  if (running) {
    const lines: string[] = [];

    for (const entry of src.journal)
      lines.push(
        JSON.stringify(await scrub.jsonPaced(entry, 'journal.jsonl', pace)),
      );

    add('journal.jsonl', encoder.encode(lines.join('\n')), 'Conversation');
  }

  // Its own record, without where it lived on this computer.
  await addJson(
    'meta.json',
    {
      title: meta.title,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      modelId: meta.modelId,
      contextLimit: meta.contextLimit,
      placement: meta.placement,
      worktree: Boolean(meta.worktreeId),
      forkedFrom: meta.forkedFrom,
      inheritedTurns: meta.inheritedTurns,
    },
    'Conversation',
  );

  await addFolder(src.agents, 'agents', 'Subagents');
  await addFolder(src.turns, 'turns', 'File changes');
  await addFolder(src.attachments, 'attachments', 'Attachments');
  const pagesDir = mounts[0] && threadPagesRoot(mounts[0], threadId);
  if (pagesDir) await addFolder(pagesDir, 'pages', 'Pages');
  // An import being sent on keeps what it came with: who made it, and their settings and Context.
  if (meta.imported) await addFolder(src.imported, 'origin', 'Context');

  // The Context page as the user sees it now.
  const context = await contextP;
  if (context.ok)
    await addJson(
      'context/thread-context.json',
      withoutSavedHistory(context.value, src.saved.history, running),
      'Context',
    );
  else missing.push(`Context page (${context.err.message})`);

  try {
    await addJson(
      'context/runtime.json',
      bundleRuntime(deps.settings, deps.catalog, meta, deps.mcp),
      'Settings',
    );
  } catch (err) {
    missing.push(`settings (${(err as Error).message})`);
  }

  // The long-term memory entries the thread read, by the ids that appear in it.
  const ids = new Set<string>();
  const decoder = new TextDecoder();

  for (const [path, bytes] of files) {
    if (!path.endsWith('.json') && !path.endsWith('.jsonl')) continue;
    for (const m of decoder.decode(bytes).matchAll(MEMORY_ID)) ids.add(m[0]);
    await pace.due();
  }

  // What's left to clean is small; the text kept to skip repeats would otherwise be held as long as the export is.
  scrub.forget();

  const entries = (
    await Promise.all(
      [...ids].map(id => deps.memory.get(id).catch(() => undefined)),
    )
  ).filter((e): e is MemoryEntry => Boolean(e));

  if (entries.length) await addJson('context/memory.json', entries, 'Context');
  const log = join(deps.dataDir, 'startup.log');
  if (existsSync(log)) addText('logs/startup.log', tail(log), 'Logs');

  const repos = await reposP;

  const turns = src.saved.events.filter(e => e.type === 'turn.started').length;
  // Where it came from first: the bundle it was imported from, or that bundle's own origin.
  const previous = meta.imported
    ? BundleManifest.safeParse(readJson(join(src.imported, 'manifest.json')))
    : undefined;

  const origin = previous?.success
    ? (previous.data.importedFrom ?? omitOrigin(previous.data))
    : undefined;

  const manifest: BundleManifest = {
    formatVersion: BUNDLE_FORMAT,
    app: deps.app,
    exportedAt: Date.now(),
    threadId,
    title: scrub.text(meta.title, 'title'),
    turns: turns + (running ? journalTurns(src.journal) : 0),
    running,
    repos,
    secretsRedacted: scrub.secrets,
    missing,
    ...(origin && {importedFrom: origin}),
  };

  const size = await zipSize(files);

  return {
    files,
    manifest,
    scrub,
    summary: {
      title: meta.title,
      bytes: size,
      parts: [...parts].map(([label, size]) => ({label, bytes: size})),
      secretsRedacted: scrub.secrets,
      personal: scrub.personal,
      missing,
      running,
    },
  };

  function addText(path: string, text: string, part: string) {
    add(path, encoder.encode(scrub.text(text, path)), part);
  }

  /** Every file under `dir` as `prefix/…`; text is cleaned, other files go as they are. */
  async function addFolder(dir: string, prefix: string, part: string) {
    if (!existsSync(dir)) return;
    const gunzipText = prefix === 'agents' || prefix === 'turns';
    const nextSuffix = new Map<string, number>();

    for (const file of walk(dir)) {
      const rel = relative(dir, file).split(sep);
      const preview =
        prefix === 'attachments' &&
        rel.length === 3 &&
        rel[0] === 'previews' &&
        rel[2] === PREVIEW_MANIFEST_NAME
          ? await readPreviewManifest(dirname(file))
          : null;

      if (!preview) {
        await addFile(rel, () => readFile(file));
        continue;
      }

      // A shown page's folder only lists its files, which are in a store all threads share: they go in as themselves.
      for (const [path, {sha256}] of Object.entries(preview.files))
        await addFile([...rel.slice(0, 2), ...path.split('/')], async () => {
          const gzipped = await readCasAssetByHash(sha256, deps.dataDir);

          return gzipped && gunzipSync(gzipped);
        });
    }

    async function addFile(
      rawRel: string[],
      read: () => Promise<Buffer | null>,
    ) {
      const safeRel =
        prefix === 'attachments' || prefix === 'pages'
          ? rawRel.map(seg =>
              scrub.text(seg, `${prefix} filename`).replace(/[/\\]/g, '_'),
            )
          : rawRel;

      let name = uniqueEntryName(
        `${prefix}/${safeRel.join('/')}`,
        files,
        nextSuffix,
      );

      try {
        let raw = await read();
        if (!raw) throw new Error('missing');

        if (
          gunzipText &&
          name.endsWith('.gz') &&
          raw.length >= 2 &&
          raw[0] === 0x1f &&
          raw[1] === 0x8b
        ) {
          raw = gunzipSync(raw);
          name = name.slice(0, -3);
        }

        const text = asText(raw);
        if (text === null) add(name, raw, part);
        else if (name.endsWith('.json')) {
          try {
            const parsed = JSON.parse(text);

            if (name === 'turns/index.json' && Array.isArray(parsed?.turns)) {
              for (const turn of parsed.turns) {
                if (!turn?.repos || typeof turn.repos !== 'object') continue;

                for (const repo of Object.values(
                  turn.repos as Record<string, {patch?: string | null}>,
                )) {
                  if (
                    typeof repo?.patch === 'string' &&
                    repo.patch.endsWith('.patch.gz')
                  ) {
                    repo.patch = repo.patch.slice(0, -3);
                  }
                }
              }
            }

            await addJson(name, parsed, part);
          } catch {
            addText(name, text, part);
          }
        } else addText(name, text, part);
      } catch {
        missing.push(`${name} (unreadable)`);
      }

      await pace.due();
    }
  }
}

/** The `.loopthread` file's bytes, with what the user said went wrong, cleaned like the rest. */
export function finishExport(
  prepared: PreparedExport,
  note: string | undefined,
): Promise<Uint8Array> {
  const trimmed = note?.trim().slice(0, 10_000);
  const manifest: BundleManifest = {
    ...prepared.manifest,
    ...(trimmed && {note: prepared.scrub.text(trimmed, 'note')}),
  };

  const files = new Map(prepared.files);
  files.set(
    'manifest.json',
    new TextEncoder().encode(JSON.stringify(manifest, null, 1)),
  );

  return writeZipAsync(files);
}

function walk(dir: string): string[] {
  const out: string[] = [];

  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) out.push(...walk(path));
    } else if (entry.isFile()) out.push(path);
  }

  return out;
}

/** Ensures a scrubbed archive entry name doesn't collide with an earlier file in the same zip. */
function uniqueEntryName(
  name: string,
  existing: BundleFiles,
  nextSuffix: Map<string, number>,
): string {
  if (!existing.has(name)) return name;
  const slash = name.lastIndexOf('/');
  const dot = name.lastIndexOf('.');
  const hasExt = dot > slash + 1;
  const stem = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : '';

  for (let n = nextSuffix.get(name) ?? 2; ; n++) {
    const candidate = `${stem}-${n}${ext}`;

    if (!existing.has(candidate)) {
      nextSuffix.set(name, n + 1);

      return candidate;
    }
  }
}

/** The file as text, or null when it's binary (not valid UTF-8, or has NUL bytes). */
function asText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;

  try {
    return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  } catch {
    return null;
  }
}

function readJson(path: string): unknown {
  return readJsonFile(path, undefined);
}

function omitOrigin(manifest: BundleManifest) {
  const {importedFrom: _, ...rest} = manifest;

  return rest;
}

/** The last 200 KB of a log, so an old install's log doesn't swell the file. */
function tail(path: string): string {
  const size = statSync(path).size;
  const text = readFileSync(path, 'utf8');

  return size > 200_000 ? text.slice(-200_000) : text;
}

/**
 * The Context page without its messages when they're the conversation `thread.json` already holds, which they are
 * whenever no turn is running: on a long thread that's half the export, cleaned and compressed a second time. Mid-turn
 * the page's messages are ahead of the saved ones, so they're kept. History only grows, so the same length and the same
 * last message mean the same messages.
 */
function withoutSavedHistory(
  context: ThreadContext,
  saved: readonly unknown[],
  running: boolean,
): ThreadContext | (Omit<ThreadContext, 'messages'> & {messagesIn: string}) {
  const {messages, ...rest} = context;
  const same =
    !running &&
    Array.isArray(messages) &&
    messages.length === saved.length &&
    JSON.stringify(messages.at(-1)) === JSON.stringify(saved.at(-1));

  return same ? {...rest, messagesIn: 'thread.json history'} : context;
}

/** Turns started in a running turn's journal that the saved file doesn't have yet. */
function journalTurns(journal: readonly {events: {type: string}[]}[]): number {
  return journal.flatMap(e => e.events).filter(e => e.type === 'turn.started')
    .length;
}
