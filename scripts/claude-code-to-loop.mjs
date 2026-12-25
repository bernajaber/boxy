#!/usr/bin/env node
/**
 * Convert Claude Code session files (`~/.claude/projects/<bucket>/<id>.jsonl`)
 * into `.loopthread` bundles that can be imported directly into n8n Werk via
 * "Import thread…" (Command Palette or Sidebar project menu).
 *
 * Zero external dependencies - runs with Node.js >= 18.
 *
 * Usage:
 *   node scripts/claude-code-to-loop.mjs --list [--project /path/to/repo]
 *   node scripts/claude-code-to-loop.mjs <path-to.jsonl | session-id> [-o out.loopthread]
 *   node scripts/claude-code-to-loop.mjs --project /path/to/repo [-o ./out-dir]
 *   node scripts/claude-code-to-loop.mjs --all [-o ./out-dir]
 */

import {randomUUID} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {arch, homedir, platform} from 'node:os';
import {basename, dirname, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {crc32 as nodeCrc32, deflateRawSync} from 'node:zlib';

const BUNDLE_FORMAT = 1;
const DEFAULT_MAX_TOOL_OUTPUT = 8_000;
const SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

// ---------------------------------------------------------------------------
// Minimal zero-dependency ZIP writer (standard PKZIP, DEFLATE compression)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);

  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }

  return table;
})();

function computeCrc32(buf) {
  if (typeof nodeCrc32 === 'function') return nodeCrc32(buf) >>> 0;
  let crc = 0xffffffff;

  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }

  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Builds a standard ZIP archive from a Map<string, Uint8Array>.
 * Uses DEFLATE (method 8) for all entries.
 */
export function buildZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, raw] of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const uncompressed = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const compressed = deflateRawSync(uncompressed, {level: 6});
    const crc = computeCrc32(uncompressed);

    // Local file header (30 bytes + filename)
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0); // signature
    local.writeUInt16LE(20, 4); // version needed (2.0)
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(8, 8); // compression: DEFLATE
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0, 12); // mod date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(uncompressed.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra len
    nameBuf.copy(local, 30);

    localParts.push(local, compressed);

    // Central directory header (46 bytes + filename)
    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0); // signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8); // UTF-8 flag
    central.writeUInt16LE(8, 10); // compression: DEFLATE
    central.writeUInt16LE(0, 12); // mod time
    central.writeUInt16LE(0, 14); // mod date
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(uncompressed.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra len
    central.writeUInt16LE(0, 32); // comment len
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42); // relative offset of local header
    nameBuf.copy(central, 46);

    centralParts.push(central);
    offset += local.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir disk
  eocd.writeUInt16LE(files.size, 8); // entries on this disk
  eocd.writeUInt16LE(files.size, 10); // total entries
  eocd.writeUInt32LE(centralDir.length, 12); // central dir size
  eocd.writeUInt32LE(offset, 16); // central dir offset
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
}

// ---------------------------------------------------------------------------
// Claude Code session discovery & parsing
// ---------------------------------------------------------------------------

/** Claude Code's bucket folder name for a cwd: `~/.claude/projects/<this>/`. */
export function claudeProjectBucketName(cwd) {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

function isInjectedPrefix(text) {
  const lower = text.trimStart().toLowerCase();

  return (
    lower.startsWith('# agents.md instructions') ||
    lower.startsWith('<instructions>') ||
    lower.startsWith('<command-name>') ||
    lower.startsWith('<local-command-caveat>')
  );
}

function cleanTitle(text) {
  if (!text) return null;
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (!trimmed || isInjectedPrefix(trimmed)) return null;

  return trimmed.length > 120 ? `${trimmed.slice(0, 119)}…` : trimmed;
}

function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;

  if (typeof value === 'string') {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }

  return undefined;
}

function stringifyToolResultContent(content) {
  if (typeof content === 'string') return content;

  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;

        if (part && typeof part === 'object' && typeof part.text === 'string') {
          return part.text;
        }

        return '';
      })
      .filter(Boolean)
      .join('\n');
  }

  if (content && typeof content === 'object') return JSON.stringify(content);

  return '';
}

function truncateText(text, maxChars) {
  if (!text || text.length <= maxChars) return text;
  const omitted = text.length - maxChars;

  return `${text.slice(0, maxChars)}\n… [truncated ${omitted} chars]`;
}

function summarizeToolCall(name, input) {
  if (!input || typeof input !== 'object') return name;

  const pick = (...keys) => {
    for (const k of keys) {
      if (typeof input[k] === 'string' && input[k].trim()) {
        return input[k].trim();
      }
    }

    return null;
  };

  const target = pick(
    'file_path',
    'path',
    'command',
    'pattern',
    'query',
    'url',
    'description',
    'prompt',
  );

  if (!target) return name;
  const compact = target.replace(/\s+/g, ' ');
  const clipped = compact.length > 90 ? `${compact.slice(0, 89)}…` : compact;

  return `${name}: ${clipped}`;
}

function extractUserTextParts(content) {
  if (typeof content === 'string') {
    const trimmed = content.trim();

    return trimmed && !isInjectedPrefix(trimmed) ? [trimmed] : [];
  }

  if (!Array.isArray(content)) return [];
  const texts = [];

  for (const part of content) {
    if (!part || typeof part !== 'object') continue;

    if (part.type === 'text' && typeof part.text === 'string') {
      const trimmed = part.text.trim();
      if (trimmed && !isInjectedPrefix(trimmed)) texts.push(trimmed);
    }
  }

  return texts;
}

function extractToolResults(content) {
  if (!Array.isArray(content)) return [];
  const results = [];

  for (const part of content) {
    if (!part || typeof part !== 'object') continue;

    if (part.type === 'tool_result' && typeof part.tool_use_id === 'string') {
      results.push({
        toolUseId: part.tool_use_id,
        isError: part.is_error === true,
        output: stringifyToolResultContent(part.content),
      });
    }
  }

  return results;
}

/**
 * Parses a Claude Code `.jsonl` session file into structured turns and metadata.
 */
export function parseClaudeSession(jsonlText, fallbackId = randomUUID()) {
  const lines = jsonlText.split(/\r?\n/);
  const records = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') records.push(obj);
    } catch {
      // Ignore truncated/corrupt lines
    }
  }

  let sessionId = fallbackId;
  let customTitle = null;
  let cwd = null;
  let gitBranch = null;
  let isHelper = false;
  let createdAt;
  let updatedAt;

  /**
   * Turns collected in order. Each turn has:
   * - userText: string
   * - at?: number
   * - steps: Array<{kind: 'text', text: string} | {kind: 'tool', id: string, name: string, input: unknown, ok?: boolean, output?: string}>
   * - usage: {inputTokens: number, outputTokens: number}
   */
  const turns = [];
  let currentTurn = null;
  const toolById = new Map();
  const counted = new Set();

  for (const rec of records) {
    const ts = parseTimestamp(rec.timestamp);

    if (ts !== undefined) {
      if (createdAt === undefined || ts < createdAt) createdAt = ts;
      if (updatedAt === undefined || ts > updatedAt) updatedAt = ts;
    }

    if (typeof rec.sessionId === 'string' && rec.sessionId) {
      sessionId = rec.sessionId;
    }

    if (typeof rec.cwd === 'string' && rec.cwd && !cwd) {
      cwd = rec.cwd;
    }

    if (typeof rec.gitBranch === 'string' && rec.gitBranch && !gitBranch) {
      gitBranch = rec.gitBranch;
    }

    if (rec.type === 'user' && rec.entrypoint === 'sdk-cli') {
      isHelper = true;
    }

    if (rec.type === 'custom-title' && typeof rec.customTitle === 'string') {
      const t = cleanTitle(rec.customTitle);
      if (t) customTitle = t;
      continue;
    }

    // Skip sidechain (subagent) records and harness metadata injections.
    if (rec.isSidechain === true || rec.isMeta === true) continue;

    if (rec.type === 'user') {
      const content = rec.message?.content;
      const toolResults = extractToolResults(content);

      for (const tr of toolResults) {
        const call = toolById.get(tr.toolUseId);

        if (call) {
          call.ok = !tr.isError;
          call.output = tr.output;
        }
      }

      const userTexts = extractUserTextParts(content);

      if (userTexts.length > 0) {
        currentTurn = {
          userText: userTexts.join('\n\n'),
          at: ts,
          steps: [],
          usage: {inputTokens: 0, outputTokens: 0},
        };

        turns.push(currentTurn);
      }

      continue;
    }

    if (rec.type === 'assistant') {
      if (!currentTurn) {
        // Rare: assistant message before any non-injected user prompt.
        currentTurn = {
          userText: '(continued session)',
          at: ts,
          steps: [],
          usage: {inputTokens: 0, outputTokens: 0},
        };

        turns.push(currentTurn);
      }

      const usage = rec.message?.usage;
      const messageId = rec.message?.id;

      // A message has a record per content block, each with the usage of all of it.
      if (usage && typeof usage === 'object' && !counted.has(messageId)) {
        if (messageId) counted.add(messageId);

        if (typeof usage.input_tokens === 'number') {
          currentTurn.usage.inputTokens += usage.input_tokens;
        }

        if (typeof usage.output_tokens === 'number') {
          currentTurn.usage.outputTokens += usage.output_tokens;
        }
      }

      const content = rec.message?.content;

      if (typeof content === 'string') {
        const trimmed = content.trim();
        if (trimmed) currentTurn.steps.push({kind: 'text', text: trimmed});
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (!part || typeof part !== 'object') continue;

          if (part.type === 'text' && typeof part.text === 'string') {
            const trimmed = part.text.trim();
            if (trimmed) currentTurn.steps.push({kind: 'text', text: trimmed});
          } else if (
            part.type === 'tool_use' &&
            typeof part.name === 'string'
          ) {
            const callId =
              typeof part.id === 'string' && part.id ? part.id : randomUUID();

            const step = {
              kind: 'tool',
              id: callId,
              name: part.name,
              input: part.input ?? {},
              ok: undefined,
              output: undefined,
            };

            currentTurn.steps.push(step);
            toolById.set(callId, step);
          }
        }
      }
    }
  }

  const firstUserTitle =
    turns.length > 0 ? cleanTitle(turns[0].userText) : null;

  const title =
    customTitle ?? firstUserTitle ?? '(untitled Claude Code session)';

  return {
    sessionId,
    title,
    cwd,
    gitBranch,
    isHelper,
    createdAt: createdAt ?? Date.now(),
    updatedAt: updatedAt ?? Date.now(),
    turns,
  };
}

// ---------------------------------------------------------------------------
// Path scrubbing (matches Loop's $project / ~ placeholders)
// ---------------------------------------------------------------------------

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeScrubber(cwd, homeDir) {
  const swaps = [];
  if (cwd && cwd.length > 1) swaps.push([cwd, '$project']);
  if (homeDir && homeDir.length > 1) swaps.push([homeDir, '~']);
  swaps.sort((a, b) => b[0].length - a[0].length);

  const compiled = swaps.map(([from, to]) => [
    from,
    to,
    new RegExp(`${escapeRegex(from)}(?=[/\\\\"'\\s:,;)\\]]|$)`, 'g'),
  ]);

  const scrubString = str => {
    let out = str;

    for (const [from, to, re] of compiled) {
      if (out.includes(from)) out = out.replace(re, to);
    }

    return out;
  };

  const scrubValue = val => {
    if (typeof val === 'string') return scrubString(val);
    if (Array.isArray(val)) return val.map(scrubValue);

    if (val && typeof val === 'object') {
      const copy = {};
      for (const [k, v] of Object.entries(val)) copy[k] = scrubValue(v);

      return copy;
    }

    return val;
  };

  return {scrubString, scrubValue};
}

// ---------------------------------------------------------------------------
// Convert parsed Claude Code session -> Loop `.loopthread` bundle bytes
// ---------------------------------------------------------------------------

/**
 * Converts a parsed Claude Code session into a `.loopthread` ZIP buffer that
 * Loop's `readThreadBundle` and `importThreadBundle` accept directly.
 */
export function convertSessionToLoopBundle(parsed, opts = {}) {
  const includeTools = opts.includeTools !== false;
  const maxToolOutput = opts.maxToolOutput ?? DEFAULT_MAX_TOOL_OUTPUT;
  const home = opts.homeDir ?? homedir();
  const {scrubString, scrubValue} = makeScrubber(parsed.cwd, home);

  const threadId = parsed.sessionId || randomUUID();
  const events = [];
  const history = [];
  let seq = 0;

  const pushEvent = ev => {
    events.push({sessionId: threadId, seq: seq++, ...ev});
  };

  const pushHistory = (role, content) => {
    const text = content.trim();
    if (!text) return;
    const prev = history[history.length - 1];

    if (prev && prev.role === role) {
      prev.content = `${prev.content}\n\n${text}`;
    } else {
      history.push({role, content: text});
    }
  };

  for (const turn of parsed.turns) {
    const userText = scrubString(turn.userText);
    pushEvent({
      type: 'turn.started',
      text: userText,
      ...(turn.at !== undefined && {at: turn.at}),
    });

    pushHistory('user', userText);

    const assistantHistoryChunks = [];
    const toolSummaries = [];

    for (const step of turn.steps) {
      if (step.kind === 'text') {
        const text = scrubString(step.text);
        pushEvent({type: 'assistant.delta', text});
        assistantHistoryChunks.push(text);
      } else if (step.kind === 'tool') {
        const cleanInput = scrubValue(step.input);
        const summary = scrubString(summarizeToolCall(step.name, cleanInput));
        toolSummaries.push(summary);

        if (includeTools) {
          pushEvent({
            type: 'tool.started',
            callId: step.id,
            tool: step.name,
            input: cleanInput,
          });

          const output =
            step.output !== undefined
              ? scrubString(truncateText(step.output, maxToolOutput))
              : undefined;

          pushEvent({
            type: 'tool.finished',
            callId: step.id,
            ok: step.ok ?? true,
            summary:
              step.ok === undefined && step.output === undefined
                ? `${summary} (no result recorded)`
                : summary,
            ...(output !== undefined && {output}),
          });
        }
      }
    }

    // Fold Claude Code's tool calls into a compact text note in `history` so
    // Loop's LLM gets the context without foreign tool_use schemas.
    if (toolSummaries.length > 0) {
      const toolNote = `[Claude Code tools used: ${toolSummaries.join('; ')}]`;

      if (assistantHistoryChunks.length > 0) {
        assistantHistoryChunks.unshift(toolNote);
      } else {
        assistantHistoryChunks.push(toolNote);
      }
    }

    if (assistantHistoryChunks.length > 0) {
      pushHistory('assistant', assistantHistoryChunks.join('\n\n'));
    }

    pushEvent({
      type: 'turn.finished',
      status: 'completed',
      usage: {
        inputTokens: turn.usage.inputTokens,
        outputTokens: turn.usage.outputTokens,
      },
    });
  }

  const manifest = {
    formatVersion: BUNDLE_FORMAT,
    app: {
      version: 'claude-code-import',
      os: platform(),
      arch: arch(),
    },
    exportedAt: Date.now(),
    threadId,
    title: scrubString(parsed.title),
    turns: parsed.turns.length,
    running: false,
    note: `Migrated from Claude Code session ${threadId}`,
    repos: parsed.cwd
      ? [{folder: '$project', branch: parsed.gitBranch ?? null, commit: null}]
      : [],
    secretsRedacted: 0,
    missing: [],
    source: {
      kind: 'agent-session',
      agent: 'claude',
      sessionId: threadId,
    },
  };

  const meta = {
    title: manifest.title,
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
  };

  const enc = new TextEncoder();
  const files = new Map([
    ['manifest.json', enc.encode(JSON.stringify(manifest, null, 2))],
    ['thread.json', enc.encode(JSON.stringify({history, events}, null, 2))],
    ['meta.json', enc.encode(JSON.stringify(meta, null, 2))],
  ]);

  return {
    bytes: buildZip(files),
    manifest,
    turns: parsed.turns.length,
  };
}

// ---------------------------------------------------------------------------
// Discovery helpers for `~/.claude/projects`
// ---------------------------------------------------------------------------

function discoverClaudeSessions(claudeProjectsDir, projectFilter) {
  if (!existsSync(claudeProjectsDir)) return [];
  const buckets = readdirSync(claudeProjectsDir, {withFileTypes: true}).filter(
    d => d.isDirectory(),
  );

  const encodedFilter = projectFilter
    ? claudeProjectBucketName(resolve(projectFilter))
    : null;

  const found = [];

  for (const bucket of buckets) {
    if (
      encodedFilter &&
      bucket.name !== encodedFilter &&
      !bucket.name.startsWith(`${encodedFilter}-`)
    ) {
      continue;
    }

    const dir = join(claudeProjectsDir, bucket.name);

    for (const entry of readdirSync(dir, {withFileTypes: true})) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const id = basename(entry.name, '.jsonl');
      if (!SESSION_ID_RE.test(id)) continue;
      const filePath = join(dir, entry.name);
      const mtimeMs = statSync(filePath).mtimeMs;
      found.push({id, filePath, mtimeMs});
    }
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs);

  return found;
}

function slugify(text, fallback) {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);

  return slug || fallback;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function printUsage() {
  console.log(`Convert Claude Code sessions into n8n Werk .loopthread bundles.

Usage:
  node scripts/claude-code-to-loop.mjs --list [--project <dir>]
  node scripts/claude-code-to-loop.mjs <file.jsonl | session-id> [-o <out.loopthread>]
  node scripts/claude-code-to-loop.mjs --project <dir> [-o <out-dir>]
  node scripts/claude-code-to-loop.mjs --all [-o <out-dir>]

Options:
  -o, --out <path>           Output .loopthread file (single) or directory (batch)
  --project <dir>            Filter to sessions under a project directory
  --all                      Convert all non-helper Claude Code sessions
  --list                     List discovered Claude Code sessions without converting
  --no-tools                 Omit tool call events from the n8n Werk transcript
  --max-tool-output <chars>  Max chars kept per tool output (default: ${DEFAULT_MAX_TOOL_OUTPUT})
  --claude-dir <dir>         Override ~/.claude/projects directory
  -h, --help                 Show this help

Then open n8n Werk and run "Import thread…" (Command Palette or Sidebar project menu).`);
}

function parseArgs(argv) {
  const args = {
    targets: [],
    out: null,
    project: null,
    all: false,
    list: false,
    includeTools: true,
    maxToolOutput: DEFAULT_MAX_TOOL_OUTPUT,
    claudeDir: join(homedir(), '.claude', 'projects'),
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];

    if (a === '-h' || a === '--help') args.help = true;
    else if (a === '--all') args.all = true;
    else if (a === '--list') args.list = true;
    else if (a === '--no-tools') args.includeTools = false;
    else if (a === '-o' || a === '--out') args.out = argv[++i];
    else if (a === '--project') args.project = argv[++i];
    else if (a === '--claude-dir') args.claudeDir = argv[++i];
    else if (a === '--max-tool-output') {
      const n = Number(argv[++i]);

      if (!Number.isFinite(n) || n < 0) {
        throw new Error('--max-tool-output must be a non-negative number');
      }

      args.maxToolOutput = n;
    } else if (a.startsWith('-')) {
      throw new Error(`Unknown option: ${a}`);
    } else {
      args.targets.push(a);
    }
  }

  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (
    args.help ||
    (!args.list && !args.all && !args.project && args.targets.length === 0)
  ) {
    printUsage();
    process.exit(args.help ? 0 : 1);
  }

  if (args.list) {
    const sessions = discoverClaudeSessions(args.claudeDir, args.project);

    if (sessions.length === 0) {
      console.log('No Claude Code sessions found.');

      return;
    }

    for (const s of sessions) {
      const parsed = parseClaudeSession(readFileSync(s.filePath, 'utf8'), s.id);
      if (parsed.isHelper || parsed.turns.length === 0) continue;
      const date = new Date(s.mtimeMs)
        .toISOString()
        .slice(0, 16)
        .replace('T', ' ');

      console.log(
        `${s.id}  ${date}  (${parsed.turns.length} turns)  ${parsed.title}`,
      );

      if (parsed.cwd) console.log(`  cwd: ${parsed.cwd}`);
    }

    return;
  }

  // Resolve target files
  const filesToConvert = [];

  if (args.all || (args.project && args.targets.length === 0)) {
    const discovered = discoverClaudeSessions(args.claudeDir, args.project);
    for (const s of discovered) filesToConvert.push(s.filePath);
  } else {
    const discovered = discoverClaudeSessions(args.claudeDir, null);

    for (const target of args.targets) {
      if (existsSync(target)) {
        filesToConvert.push(resolve(target));
      } else {
        const match = discovered.find(
          s => s.id === target || s.id.startsWith(target),
        );

        if (!match) {
          throw new Error(`Session not found: ${target}`);
        }

        filesToConvert.push(match.filePath);
      }
    }
  }

  if (filesToConvert.length === 0) {
    console.log('No Claude Code sessions matched.');

    return;
  }

  const isBatch =
    filesToConvert.length > 1 || args.all || Boolean(args.project);

  const outDir = isBatch ? resolve(args.out ?? 'loopthreads') : null;
  if (outDir) mkdirSync(outDir, {recursive: true});

  let converted = 0;
  let skipped = 0;

  for (const filePath of filesToConvert) {
    const fallbackId = basename(filePath, '.jsonl');
    const parsed = parseClaudeSession(
      readFileSync(filePath, 'utf8'),
      fallbackId,
    );

    if (isBatch && (parsed.isHelper || parsed.turns.length === 0)) {
      skipped++;
      continue;
    }

    if (parsed.turns.length === 0) {
      console.warn(`Skipping ${filePath}: no conversation turns found.`);
      skipped++;
      continue;
    }

    const {bytes, manifest} = convertSessionToLoopBundle(parsed, {
      includeTools: args.includeTools,
      maxToolOutput: args.maxToolOutput,
    });

    const slug = slugify(manifest.title, fallbackId.slice(0, 8));
    const shortId = fallbackId.slice(0, 8);
    let outPath;

    if (isBatch) {
      outPath = join(outDir, `${slug}-${shortId}.loopthread`);
    } else if (args.out) {
      outPath = args.out.endsWith('.loopthread')
        ? resolve(args.out)
        : join(resolve(args.out), `${slug}-${shortId}.loopthread`);
    } else {
      outPath = resolve(`${slug}-${shortId}.loopthread`);
    }

    mkdirSync(dirname(outPath), {recursive: true});
    writeFileSync(outPath, bytes);
    converted++;
    console.log(
      `Wrote ${relative(process.cwd(), outPath) || outPath} (${manifest.turns} turns) - ${manifest.title}`,
    );
  }

  console.log(
    `\nDone: ${converted} converted${skipped ? `, ${skipped} skipped` : ''}. Import in n8n Werk via Command Palette → "Import thread…".`,
  );
}

const isDirectRun =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  try {
    main();
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
