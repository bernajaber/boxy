import {execFile} from 'node:child_process';
import {createReadStream} from 'node:fs';
import {readdir, stat} from 'node:fs/promises';
import {basename, join, relative} from 'node:path';
import {createInterface} from 'node:readline';
import {promisify} from 'node:util';

import {
  AGENT_SESSION_ID_PATTERN,
  type AgentSession,
  type AgentSessionAgent,
  type AgentSessionMatch,
  type AgentSessionScope,
  type AgentSessionTranscript,
  type AgentSessionTranscriptEntry,
} from '@n8n-werk/protocol/host-api/agent-sessions';

import {bundledBinDir} from '../platform';

const execFileAsync = promisify(execFile);

/** Lines read per session file before giving up on finding a title: cheap even for very long transcripts. */
const HEAD_LINE_CAP = 400;
/** Sessions returned per scan, across both agents: bounds how many files get parsed. */
const MAX_SESSIONS = 300;
/** Lines scanned per file for a content search: generous, but bounds a huge transcript. */
const SEARCH_LINE_CAP = 4000;
/** Matching sessions a content search returns before it stops reading further files. */
const SEARCH_MATCH_CAP = 50;
/** A raw JSONL line longer than this is almost certainly a big tool result or file dump: skip it unparsed. */
const SEARCH_LINE_MAX_CHARS = 20_000;
/** Files one ripgrep run looks through: common words stop after the first runs, and the paths fit a command line. */
const SEARCH_FILE_BATCH = 100;
/** Parsed session files kept between scans: more than the MAX_SESSIONS per agent that both scopes look at. */
const MAX_PARSED_FILES = 1000;
/** Lines read per file for a transcript, and entries built from them, before giving up on a huge session. */
const TRANSCRIPT_LINE_CAP = 5000;
const TRANSCRIPT_ENTRY_CAP = 500;

/** Whether `text` starts a harness-injected turn (Claude's/Codex's AGENTS.md or instructions block), not a real prompt. */
function isInjectedPrefix(text: string): boolean {
  const lower = text.trimStart().toLowerCase();

  return (
    lower.startsWith('# agents.md instructions') ||
    lower.startsWith('<instructions>')
  );
}

/** A title from raw text, or null when it's empty or a harness injection, not something a user typed. */
function cleanTitle(text: string | null | undefined): string | null {
  if (!text) return null;
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (!trimmed || isInjectedPrefix(trimmed)) return null;

  return trimmed.length > 120 ? `${trimmed.slice(0, 119)}…` : trimmed;
}

/** The first plain text in a message's content: a string (Claude/Codex user turns), or the first text part of an array. */
function contentText(content: unknown): string | null {
  if (typeof content === 'string') return content;

  if (Array.isArray(content)) {
    for (const part of content)
      if (
        part &&
        typeof part === 'object' &&
        typeof (part as {text?: unknown}).text === 'string'
      )
        return (part as {text: string}).text;
  }

  return null;
}

/** Every plain text part of a message's content, joined: tool_use/tool_result/reasoning blocks have none. */
function allText(content: unknown): string {
  if (typeof content === 'string') return content;

  if (Array.isArray(content))
    return content
      .filter(
        (part): part is {text: string} =>
          !!part &&
          typeof part === 'object' &&
          typeof (part as {text?: unknown}).text === 'string',
      )
      .map(part => part.text)
      .join('\n');

  return '';
}

/** A short snippet of `text` centered on the first case-insensitive match of `query`, or null when it doesn't match. */
function snippetAround(text: string, query: string): string | null {
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  if (at < 0) return null;

  const start = Math.max(0, at - 40);
  const end = Math.min(text.length, at + query.length + 40);
  const snippet = text.slice(start, end).replace(/\s+/g, ' ').trim();

  return `${start > 0 ? '…' : ''}${snippet}${end < text.length ? '…' : ''}`;
}

/** Claude Code's bucket folder name for a cwd: `~/.claude/projects/<this>/`. */
function claudeProjectBucketName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/** Whether `cwd` sits inside (or is) one of the checkout's folders. */
export function sessionInScope(
  cwd: string | null,
  checkoutDirs: readonly string[],
): boolean {
  if (!cwd) return false;

  return checkoutDirs.some(dir => {
    const rel = relative(dir, cwd);

    return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'));
  });
}

/** Whether a Claude project bucket name belongs to one of the checkout's folders (same ambiguity Claude itself has: a folder's bucket name is also a prefix of its subfolders' bucket names). */
function bucketMatchesScope(
  bucketName: string,
  checkoutDirs: readonly string[],
): boolean {
  return checkoutDirs.some(dir => {
    const encoded = claudeProjectBucketName(dir);

    return bucketName === encoded || bucketName.startsWith(`${encoded}-`);
  });
}

async function readHead(filePath: string, cap: number): Promise<string[]> {
  const lines: string[] = [];
  const input = createReadStream(filePath, {encoding: 'utf8'});
  const rl = createInterface({input, crlfDelay: Infinity});

  try {
    for await (const line of rl) {
      if (lines.length >= cap) break;
      lines.push(line);
    }
  } finally {
    rl.close();
    // Closing readline leaves the file open when we stop before its end.
    input.destroy();
  }

  return lines;
}

/** One JSONL line, parsed; null for a blank line, a truncated last line (we stopped mid-file), or a corrupt one. */
function parseRecord(line: string): Record<string, unknown> | null {
  if (!line.trim()) return null;

  try {
    const value: unknown = JSON.parse(line);

    return value && typeof value === 'object'
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseJsonl(lines: readonly string[]): Record<string, unknown>[] {
  return lines.map(parseRecord).filter(r => r !== null);
}

/** Parses a Claude Code session file (`~/.claude/projects/<bucket>/<id>.jsonl`) into its title, cwd and id. */
export async function parseClaudeSessionFile(
  filePath: string,
  mtimeMs: number,
): Promise<AgentSession | null> {
  const id = basename(filePath, '.jsonl');
  if (!AGENT_SESSION_ID_PATTERN.test(id)) return null;

  const records = parseJsonl(await readHead(filePath, HEAD_LINE_CAP));
  let customTitle: string | null = null;
  let firstUserTitle: string | null = null;
  let cwd: string | null = null;
  let isHelper = false;

  for (const record of records) {
    if (typeof record.cwd === 'string' && !cwd) cwd = record.cwd;

    // A one-shot `claude -p` call another tool makes (e.g. this app's own commit-message or title generator): not
    // something the user sat down for, so it doesn't belong in a list of their sessions.
    if (record.type === 'user' && record.entrypoint === 'sdk-cli')
      isHelper = true;

    if (
      record.type === 'custom-title' &&
      typeof record.customTitle === 'string'
    ) {
      customTitle = cleanTitle(record.customTitle);
      if (customTitle) break; // Highest priority: nothing later can override it.
    }

    if (record.type === 'user' && isClaudeTurn(record) && !firstUserTitle) {
      const message = record.message as {content?: unknown} | undefined;
      firstUserTitle = cleanTitle(contentText(message?.content));
    }
  }

  if (isHelper) return null;

  return {
    id,
    agent: 'claude',
    title: customTitle ?? firstUserTitle ?? '(untitled session)',
    cwd,
    filePath,
    updatedAt: new Date(mtimeMs).toISOString(),
  };
}

const CODEX_FILENAME_RE =
  /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl$/;

/** Parses a Codex session file (`~/.codex/sessions/<date buckets>/rollout-*.jsonl`) into its title, cwd and id. */
export async function parseCodexSessionFile(
  filePath: string,
  mtimeMs: number,
): Promise<AgentSession | null> {
  const match = CODEX_FILENAME_RE.exec(basename(filePath));
  const id = match?.[1];
  if (!id || !AGENT_SESSION_ID_PATTERN.test(id)) return null;

  const records = parseJsonl(await readHead(filePath, HEAD_LINE_CAP));
  let metaTitle: string | null = null;
  let firstUserTitle: string | null = null;
  let cwd: string | null = null;
  let isHelper = false;

  for (const record of records) {
    const payload = record.payload as Record<string, unknown> | undefined;
    if (!cwd && typeof payload?.cwd === 'string') cwd = payload.cwd;

    // A one-shot `codex exec` call another tool makes: not something the user sat down for.
    if (record.type === 'session_meta' && payload?.originator === 'codex_exec')
      isHelper = true;

    if (record.type === 'session_meta' && !metaTitle) {
      metaTitle =
        cleanTitle(typeof payload?.title === 'string' ? payload.title : null) ??
        cleanTitle(
          typeof payload?.thread_name === 'string' ? payload.thread_name : null,
        ) ??
        cleanTitle(
          typeof payload?.threadName === 'string' ? payload.threadName : null,
        );
    }

    if (
      record.type === 'response_item' &&
      payload?.type === 'message' &&
      payload.role === 'user' &&
      !firstUserTitle
    ) {
      // The first user-role item is commonly an AGENTS.md injection; cleanTitle filters that out, not a real prompt.
      firstUserTitle = cleanTitle(contentText(payload.content));
    }
  }

  if (isHelper) return null;

  return {
    id,
    agent: 'codex',
    title: metaTitle ?? firstUserTitle ?? '(untitled session)',
    cwd,
    filePath,
    updatedAt: new Date(mtimeMs).toISOString(),
  };
}

interface SessionFile {
  path: string;
  mtimeMs: number;
  size: number;
}

async function statSessionFile(path: string): Promise<SessionFile> {
  const {mtimeMs, size} = await stat(path).catch(() => ({mtimeMs: 0, size: 0}));

  return {path, mtimeMs, size};
}

/** Parsed session files by path, least recently used first; one that has changed since is parsed again. */
const parsedFiles = new Map<
  string,
  {mtimeMs: number; size: number; session: AgentSession | null}
>();

async function parseCached(
  {path, mtimeMs, size}: SessionFile,
  parse: typeof parseClaudeSessionFile,
): Promise<AgentSession | null> {
  const known = parsedFiles.get(path);
  // Copied, since a title cut from a long prompt keeps the whole prompt in memory.
  const session =
    known?.mtimeMs === mtimeMs && known.size === size
      ? known.session
      : structuredClone(await parse(path, mtimeMs));

  parsedFiles.delete(path);
  parsedFiles.set(path, {mtimeMs, size, session});

  for (const oldest of parsedFiles.keys()) {
    if (parsedFiles.size <= MAX_PARSED_FILES) break;
    parsedFiles.delete(oldest);
  }

  return session;
}

/** Scans `~/.claude/projects`: bucket folders are named from their cwd, so scope filters cheaply before any file is read. */
async function scanClaudeSessions(
  claudeDir: string,
  opts: {scope: AgentSessionScope; checkoutDirs: readonly string[]},
): Promise<AgentSession[]> {
  const buckets = await readdir(claudeDir, {withFileTypes: true}).catch(
    () => [],
  );

  const matching = buckets.filter(
    b =>
      b.isDirectory() &&
      (opts.scope === 'all' || bucketMatchesScope(b.name, opts.checkoutDirs)),
  );

  const files: SessionFile[] = [];

  for (const bucket of matching) {
    const dir = join(claudeDir, bucket.name);
    const entries = await readdir(dir, {withFileTypes: true}).catch(() => []);

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      files.push(await statSessionFile(join(dir, entry.name)));
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const capped = files.slice(0, MAX_SESSIONS);
  const parsed = await Promise.all(
    capped.map(f => parseCached(f, parseClaudeSessionFile)),
  );

  return parsed.filter((s): s is AgentSession => s !== null);
}

/** Scans `~/.codex/sessions`: date-bucketed, not cwd-bucketed, so files are capped by recency before parsing and scope is checked after. */
async function scanCodexSessions(
  codexDir: string,
  opts: {scope: AgentSessionScope; checkoutDirs: readonly string[]},
): Promise<AgentSession[]> {
  const entries = await readdir(codexDir, {
    recursive: true,
    withFileTypes: true,
  }).catch(() => []);

  const files: SessionFile[] = [];

  for (const entry of entries) {
    if (
      !entry.isFile() ||
      !entry.name.startsWith('rollout-') ||
      !entry.name.endsWith('.jsonl')
    )
      continue;
    files.push(await statSessionFile(join(entry.parentPath, entry.name)));
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  // shortcut: capped by recency before scope filtering, so an older in-scope session can be missed when there are
  // more than MAX_SESSIONS newer out-of-scope ones; upgrade by walking further back when that's reported as an issue.
  const capped = files.slice(0, MAX_SESSIONS);
  const parsed = await Promise.all(
    capped.map(f => parseCached(f, parseCodexSessionFile)),
  );

  const sessions = parsed.filter((s): s is AgentSession => s !== null);

  return opts.scope === 'checkout'
    ? sessions.filter(s => sessionInScope(s.cwd, opts.checkoutDirs))
    : sessions;
}

/** Past Claude Code and Codex sessions on this machine, newest first. */
export async function scanAgentSessions(
  homeDir: string,
  opts: {scope: AgentSessionScope; checkoutDirs: readonly string[]},
): Promise<AgentSession[]> {
  const [claude, codex] = await Promise.all([
    scanClaudeSessions(join(homeDir, '.claude', 'projects'), opts),
    scanCodexSessions(join(homeDir, '.codex', 'sessions'), opts),
  ]);

  return [...claude, ...codex]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, MAX_SESSIONS);
}

/** A Claude user or assistant turn. `isMeta` marks text Claude Code adds itself (a skill's body, a command's output). */
function isClaudeTurn(record: Record<string, unknown>): boolean {
  return (
    (record.type === 'user' || record.type === 'assistant') &&
    record.isMeta !== true
  );
}

/** The text of a session record worth searching: a Claude user/assistant turn, or a Codex message response item. */
function recordText(
  agent: AgentSessionAgent,
  record: Record<string, unknown>,
): string {
  if (agent === 'claude') {
    if (!isClaudeTurn(record)) return '';
    const message = record.message as {content?: unknown} | undefined;

    return allText(message?.content);
  }

  const payload = record.payload as Record<string, unknown> | undefined;

  return record.type === 'response_item' && payload?.type === 'message'
    ? allText(payload.content)
    : '';
}

/** Whether JSON escapes some of `query`, so a line holding it doesn't hold it as written. */
function hasJsonEscapes(query: string): boolean {
  return /["\\\p{Cc}]/u.test(query);
}

/**
 * A ripgrep pattern (case-insensitive) found in every file `searchSessionText` finds `query` in, and in some it
 * doesn't. Null when there's none: a newline also matches between two text parts, and ripgrep can't be given half a
 * surrogate pair or find the U+FFFD that a broken byte is read as.
 */
function candidatePattern(query: string): string | null {
  if (/[\n\uFFFD\p{Cs}]/u.test(query)) return null;
  const escaped = hasJsonEscapes(query);

  return [...query.toLowerCase()]
    .map(char => {
      // The uppercase form is for letters newer than ripgrep's Unicode tables.
      const forms = [char, char.toUpperCase()].map(form =>
        JSON.stringify(form)
          .slice(1, -1)
          .replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'),
      );

      // İ lowercases to an i and a combining dot, which ripgrep doesn't know.
      if (char === 'i') forms.push('İ');
      if (escaped) forms.push('(?:\\\\u[0-9a-f]{4}){1,2}');
      if (escaped && char === '/') forms.push('\\\\/');

      return `(?:${[...new Set(forms)].join('|')})${char === '\u0307' ? '?' : ''}`;
    })
    .join('');
}

/** The files `pattern` is found in, by the bundled ripgrep; null when it's missing or fails. */
async function filesMatching(
  pattern: string,
  files: readonly string[],
  rg: string,
): Promise<Set<string> | null> {
  try {
    const {stdout} = await execFileAsync(rg, [
      '--no-config',
      '--files-with-matches',
      '--null',
      '--ignore-case',
      '--text',
      '--encoding=none',
      '-e',
      pattern,
      '--',
      ...files,
    ]);

    return new Set(stdout.split('\0'));
  } catch (error) {
    // 1 is "found nothing"; 2 can also mean one file couldn't be read.
    return (error as {code?: unknown}).code === 1 ? new Set() : null;
  }
}

/** The first snippet of `filePath`'s user/assistant text matching `query` (case-insensitive), or null. */
async function searchSessionText(
  filePath: string,
  agent: AgentSessionAgent,
  query: string,
): Promise<string | null> {
  const lines = await readHead(filePath, SEARCH_LINE_CAP);
  const needle = query.toLowerCase();
  // A JSON line holds text as written unless it has characters JSON escapes, so most lines can be skipped unparsed.
  const rawCheck = !hasJsonEscapes(query);

  for (const line of lines) {
    if (line.length > SEARCH_LINE_MAX_CHARS) continue;
    if (rawCheck && !line.toLowerCase().includes(needle)) continue;
    const record = parseRecord(line);
    if (!record) continue;

    const snippet = snippetAround(recordText(agent, record), query);
    if (snippet) return snippet;
  }

  return null;
}

/**
 * Sessions in `opts`'s scope whose body text matches `query` (case-insensitive); the title match itself is done by
 * the caller. Stops after SEARCH_MATCH_CAP matches. ripgrep picks the files worth reading; without it (`rg` missing or
 * failing) every session's head is read (seconds on ~1 GB).
 */
export async function searchAgentSessions(
  homeDir: string,
  opts: {scope: AgentSessionScope; checkoutDirs: readonly string[]},
  query: string,
  rg = join(bundledBinDir() ?? '', 'rg'),
): Promise<AgentSessionMatch[]> {
  const q = query.trim();
  if (!q) return [];

  const sessions = await scanAgentSessions(homeDir, opts);
  const pattern = candidatePattern(q);
  const results: AgentSessionMatch[] = [];
  let candidates: Set<string> | null = null;

  for (const [i, session] of sessions.entries()) {
    if (results.length >= SEARCH_MATCH_CAP) break;

    if (pattern && i % SEARCH_FILE_BATCH === 0) {
      const batch = sessions.slice(i, i + SEARCH_FILE_BATCH);
      candidates = await filesMatching(
        pattern,
        batch.map(s => s.filePath),
        rg,
      );
    }

    if (candidates && !candidates.has(session.filePath)) continue;
    const snippet = await searchSessionText(session.filePath, session.agent, q);
    if (snippet) results.push({id: session.id, agent: session.agent, snippet});
  }

  return results;
}

/** Trimmed transcript text, or null for blank text or a harness-injected turn (same rule as a session's title). */
function cleanTranscriptText(text: string): string | null {
  const trimmed = text.trim();

  return trimmed && !isInjectedPrefix(trimmed) ? trimmed : null;
}

/** A Claude record's transcript entries: its text, or one line per tool call; empty for anything else (thinking, …). */
function claudeTranscriptEntries(
  record: Record<string, unknown>,
): AgentSessionTranscriptEntry[] {
  if (!isClaudeTurn(record)) return [];
  const role = record.type as 'user' | 'assistant';
  const content = (record.message as {content?: unknown} | undefined)?.content;

  if (typeof content === 'string') {
    const text = cleanTranscriptText(content);

    return text ? [{role, text}] : [];
  }

  if (!Array.isArray(content)) return [];

  const entries: AgentSessionTranscriptEntry[] = [];

  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const p = part as Record<string, unknown>;

    if (typeof p.text === 'string') {
      const text = cleanTranscriptText(p.text);
      if (text) entries.push({role, text});
    } else if (p.type === 'tool_use' && typeof p.name === 'string') {
      entries.push({role: 'tool', text: `Called ${p.name}`});
    }
  }

  return entries;
}

/** A Codex record's transcript entries: a message's text, or one line per tool call; empty for anything else. */
function codexTranscriptEntries(
  record: Record<string, unknown>,
): AgentSessionTranscriptEntry[] {
  const payload = record.payload as Record<string, unknown> | undefined;
  if (record.type !== 'response_item' || !payload) return [];

  if (
    payload.type === 'message' &&
    (payload.role === 'user' || payload.role === 'assistant')
  ) {
    const text = cleanTranscriptText(allText(payload.content));

    return text ? [{role: payload.role, text}] : [];
  }

  if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
    const name = typeof payload.name === 'string' ? payload.name : 'a tool';

    return [{role: 'tool', text: `Called ${name}`}];
  }

  if (payload.type === 'local_shell_call')
    return [{role: 'tool', text: 'Ran a shell command'}];

  return [];
}

/** `readHead`, but also reports whether the file had more lines past `cap`. */
async function readLinesBounded(
  filePath: string,
  cap: number,
): Promise<{lines: string[]; truncated: boolean}> {
  const lines = await readHead(filePath, cap + 1);
  const truncated = lines.length > cap;

  return {lines: truncated ? lines.slice(0, cap) : lines, truncated};
}

/** A session's conversation for display in the app; `truncated` when a huge session had more than fit in the caps. */
export async function readSessionTranscript(
  filePath: string,
  agent: AgentSessionAgent,
): Promise<AgentSessionTranscript> {
  const {lines, truncated: lineCapHit} = await readLinesBounded(
    filePath,
    TRANSCRIPT_LINE_CAP,
  );

  const entries: AgentSessionTranscriptEntry[] = [];
  let entryCapHit = false;

  for (const line of lines) {
    const record = parseRecord(line);
    if (!record) continue;

    for (const entry of agent === 'claude'
      ? claudeTranscriptEntries(record)
      : codexTranscriptEntries(record)) {
      if (entries.length >= TRANSCRIPT_ENTRY_CAP) {
        entryCapHit = true;
        break;
      }

      entries.push(entry);
    }

    if (entryCapHit) break;
  }

  return {entries, truncated: lineCapHit || entryCapHit};
}
