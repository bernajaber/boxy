import {
  fail,
  historyTool,
  ok,
  toolFromDef,
  type ThreadHistoryReader,
  type Tool,
  type ToolNamespace,
} from '@n8n-werk/core';
import {z} from 'zod';

import type {Sql} from '../data/pg/sql';

const MAX_ROWS = 100;
const MAX_OUTPUT_CHARS = 20_000;
const MAX_CELL_CHARS = 4_000;
const STATEMENT_TIMEOUT_MS = 3_000;

/**
 * Restricted Postgres role created by Migration 9 (`memory_sql_reader_role_and_schema`).
 * Holds USAGE on `memory_api` and SELECT only on `memory_api.memories` and `memory_api.events`,
 * with all privileges on `public` revoked.
 */
const READER_ROLE = 'loop_memory_reader';

/**
 * Defense-in-depth blocklist for dangerous or session-mutating identifiers.
 * Primary table/privilege isolation is enforced by PostgreSQL itself via
 * `SET TRANSACTION READ ONLY` + `SET LOCAL ROLE loop_memory_reader` + `search_path = memory_api`.
 * Keeping `set_config` / `current_setting` blocked prevents a query from tampering with or
 * inspecting `app.account_id` / `app.visibilities` GUCs.
 */
const FORBIDDEN_IDENT =
  /^(insert|update|delete|drop|alter|create|truncate|grant|revoke|copy|call|do|execute|prepare|deallocate|listen|notify|set|reset|show|lock|vacuum|analyze|cluster|reindex|comment|security|pg_catalog|information_schema|pg_.*|lo_import|lo_export|lo_get|lo_put|lo_from_bytea|lo_open|lo_unlink|dblink.*|current_setting|set_config|query_to_xml.*|table_to_xml.*|schema_to_xml.*|database_to_xml.*|cursor_to_xml.*|xpath|xpath_exists|xmlexists|xmltable)$/i;

interface MemorySqlTelemetry {
  elapsedMs: number;
  rows: number;
  truncated: boolean;
  ok: boolean;
  error?: string;
}

export interface MemorySqlOptions {
  /** Postgres handle to execute read-only queries against. */
  sql: Sql;
  /** Account id for tenant isolation (`set_config('app.account_id', ..., true)`). Default `'local'`. */
  accountId?: string;
  /**
   * Optional allowed visibility tags (e.g. `['org', 'team:agent']`).
   * Enforced at the Postgres layer via `set_config('app.visibilities', ..., true)` inside `memory_api.*` views.
   */
  visibilities?: readonly string[];
  /** Statement timeout in ms (default 3000). */
  timeoutMs?: number;
  /** Optional hook for lightweight query telemetry (latency, 0-row rate, SQL error rate). */
  onQuery?: (stats: MemorySqlTelemetry) => void;
}

export interface MemorySqlResult {
  rows: Record<string, unknown>[];
  truncated: boolean;
  elapsedMs: number;
}

interface SqlToken {
  kind: 'word' | 'quoted' | 'punct';
  value: string;
  lower: string;
}

/**
 * Minimal PostgreSQL lexer that strips comments and string literals (single-quoted, `E'...'`
 * backslash-escaped, dollar-quoted) and emits identifiers (`word` / `quoted`) and punctuation.
 * Rejects `U&` Unicode-escaped identifiers/strings with a sentinel token.
 */
function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  const n = sql.length;
  let i = 0;

  while (i < n) {
    const ch = sql[i]!;

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Line comment --
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }

    // Block comment /* ... */ (supports nesting in Postgres)
    if (ch === '/' && sql[i + 1] === '*') {
      let depth = 1;
      i += 2;

      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }

      continue;
    }

    // Unicode-escaped strings/identifiers: U&'...' / U&"..."
    if (
      (ch === 'u' || ch === 'U') &&
      sql[i + 1] === '&' &&
      (sql[i + 2] === "'" || sql[i + 2] === '"')
    ) {
      tokens.push({kind: 'word', value: 'U&', lower: 'u&'});
      i += 2;
      continue;
    }

    // Escape string literal: E'...' / e'...' (handles \' and \\)
    if ((ch === 'e' || ch === 'E') && sql[i + 1] === "'") {
      i += 2;

      while (i < n) {
        if (sql[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }

        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }

          i++;
          break;
        }

        i++;
      }

      continue;
    }

    // Standard single-quoted string literal
    if (ch === "'") {
      i++;

      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }

          i++;
          break;
        }

        i++;
      }

      continue;
    }

    // Dollar-quoted string literal: $tag$...$tag$
    if (ch === '$') {
      const m = sql.slice(i).match(/^\$([A-Za-z0-9_]*)\$/);

      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        i = end === -1 ? n : end + tag.length;
        continue;
      }
    }

    // Double-quoted identifier
    if (ch === '"') {
      let val = '';
      i++;

      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            val += '"';
            i += 2;
            continue;
          }

          i++;
          break;
        }

        val += sql[i]!;
        i++;
      }

      tokens.push({kind: 'quoted', value: val, lower: val.toLowerCase()});
      continue;
    }

    // Unquoted word / identifier
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z0-9_$]/.test(sql[i]!)) i++;
      const value = sql.slice(start, i);
      tokens.push({kind: 'word', value, lower: value.toLowerCase()});
      continue;
    }

    // Punctuation (we only care about semicolons for multi-statement rejection)
    if (ch === ';') {
      tokens.push({kind: 'punct', value: ';', lower: ';'});
    }

    i++;
  }

  return tokens;
}

/**
 * Lightweight pre-check before sending a query to Postgres under `loop_memory_reader`.
 * Rejects empty queries, multiple statements, non-SELECT/WITH statements, Unicode escapes,
 * and session-mutating or system-function identifiers (like `set_config` / `pg_*`).
 *
 * Table and privilege isolation is enforced by PostgreSQL itself via the `loop_memory_reader`
 * role and the `memory_api` schema.
 */
export function validateMemorySql(query: string): string | null {
  const trimmed = query.trim().replace(/;+\s*$/, '');
  if (!trimmed) return 'Query is empty.';

  const tokens = tokenizeSql(trimmed);
  if (tokens.length === 0) return 'Query is empty.';

  if (tokens.some(t => t.value === ';')) {
    return 'Only a single SELECT/WITH statement is allowed (no semicolons).';
  }

  const first = tokens[0]!;

  if (
    first.kind !== 'word' ||
    (first.lower !== 'select' && first.lower !== 'with')
  ) {
    return 'Query must start with SELECT or WITH.';
  }

  for (const tok of tokens) {
    if (tok.kind === 'word' && tok.lower === 'u&') {
      return 'Unicode escape literals (U&) are not allowed in read-only SQL.';
    }

    if (
      (tok.kind === 'word' || tok.kind === 'quoted') &&
      FORBIDDEN_IDENT.test(tok.value)
    ) {
      return `Forbidden keyword or function in read-only SQL: ${tok.value}`;
    }
  }

  return null;
}

/**
 * Executes a validated read-only SQL query inside a `READ ONLY` Postgres transaction under
 * the restricted `loop_memory_reader` role (`search_path = memory_api`), with `statement_timeout`,
 * tenant `app.account_id`, and ACL `app.visibilities`.
 */
export async function runMemorySql(
  opts: MemorySqlOptions,
  rawQuery: string,
): Promise<MemorySqlResult> {
  const err = validateMemorySql(rawQuery);
  if (err) throw new Error(err);

  // Explicit empty visibilities list means "no visibilities allowed" (fail closed),
  // whereas `undefined` means unrestricted (single-user / local mode).
  if (opts.visibilities !== undefined && opts.visibilities.length === 0) {
    return {rows: [], truncated: false, elapsedMs: 0};
  }

  const cleaned = rawQuery.trim().replace(/;+\s*$/, '');
  const accountId = opts.accountId ?? 'local';
  const timeoutMs = opts.timeoutMs ?? STATEMENT_TIMEOUT_MS;
  const visCsv = opts.visibilities ? opts.visibilities.join(',') : '';
  const start = performance.now();

  const rows = await opts.sql.transaction(async tx => {
    await tx.exec('set transaction read only');
    await tx.query("select set_config('app.account_id', $1, true)", [
      accountId,
    ]);

    await tx.query("select set_config('app.visibilities', $1, true)", [visCsv]);
    await tx.query(
      `set local statement_timeout = '${Math.floor(timeoutMs)}ms'`,
    );

    await tx.exec(`set local role ${READER_ROLE}`);
    await tx.exec('set local search_path = memory_api');

    const wrapped = `select * from (${cleaned}\n) as _q limit ${MAX_ROWS + 1}`;

    return tx.query<Record<string, unknown>>(wrapped);
  });

  const elapsedMs = performance.now() - start;
  const truncated = rows.length > MAX_ROWS;

  return {
    rows: truncated ? rows.slice(0, MAX_ROWS) : rows,
    truncated,
    elapsedMs,
  };
}

function formatRows(
  rows: Record<string, unknown>[],
  truncated: boolean,
): string {
  if (rows.length === 0) return '(0 rows)';
  const lines: string[] = [];
  let totalChars = 0;
  let clippedRows = false;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const compact: Record<string, unknown> = {};

    for (const [k, v] of Object.entries(row)) {
      if (typeof v === 'string' && v.length > MAX_CELL_CHARS) {
        compact[k] = `${v.slice(0, MAX_CELL_CHARS)}…`;
      } else {
        compact[k] = v;
      }
    }

    const line = JSON.stringify(compact);

    if (totalChars + line.length + 1 > MAX_OUTPUT_CHARS) {
      if (lines.length === 0) {
        // Always emit at least the first row (truncated) rather than silently returning 0 rows.
        const budget = Math.max(200, MAX_OUTPUT_CHARS - 80);
        lines.push(`${line.slice(0, budget)}…`);
      }

      clippedRows = true;
      break;
    }

    lines.push(line);
    totalChars += line.length + 1;
  }

  const suffix =
    truncated || clippedRows
      ? `\n... (truncated at ${lines.length} row${lines.length === 1 ? '' : 's'}; add stricter WHERE / LIMIT / projections)`
      : `\n(${rows.length} row${rows.length === 1 ? '' : 's'})`;

  return lines.join('\n') + suffix;
}

const MEMORY_SQL_SCHEMA_DOC = `Read-only PostgreSQL query tool over org memories and events (RLS + ACL enforced, 3s timeout, max 100 rows, 20k chars).

Available views & functions (SELECT / WITH only):
1. memories(id text, scope_key text, topic text, text text, visibility text, author_id text, source_url text, occurred_at bigint, occurred_iso text, superseded_by text, updated_at bigint, search_tsv tsvector)
   Curated durable facts and preferences.
2. events(id text, source_type text, container_id text, turn_num int, seq int, role text, title text, body text, author_id text, project_id text, team text, visibility text, source_url text, occurred_at bigint, occurred_iso text, search_tsv tsvector)
   Unified event log: Boxy thread messages (source_type = 'thread', container_id = thread_id, turn_num = 1-based user turn), per-session chronological summaries (source_type = 'session_summary', container_id = thread_id), and any other recorded events.
3. search_events(p_query text, p_source_type text default null, p_since_ms bigint default null, p_until_ms bigint default null, p_limit int default 20)
   Fast indexed FTS function returning matching events (same columns as \`events\` minus \`search_tsv\`), ordered by relevance first and recency (\`occurred_at DESC\`) second. Prefer \`SELECT id, source_type, container_id, turn_num, left(body, 200), occurred_iso FROM search_events('...')\` for full-text searches over \`events\`; add \`ORDER BY occurred_at DESC, turn_num DESC\` when you need the latest value.

Tips:
- Use \`events WHERE source_type = 'session_summary' ORDER BY occurred_at\` as a compact index to find relevant sessions, then inspect the underlying \`events\` rows before reporting timelines, ordering, or specifics.
- Search both views in a single query with UNION ALL when you aren't sure whether a fact is in \`memories\` or \`events\`.
- Use \`search_tsv @@ websearch_to_tsquery('english', '...')\` for fast GIN full-text search, or \`title ILIKE '%...%'\` for thread/doc title scans.
- Never stop at the first match for mutable facts (dates, counts, decisions): sort by \`occurred_at DESC, turn_num DESC\` and check broader/synonym terms to ensure a later message didn't update or reverse it.
- To read surrounding context in a long thread, query \`events WHERE source_type = 'thread' AND container_id = '...' AND turn_num BETWEEN 180 AND 195 ORDER BY seq\`.
- Only assert facts, causes, or rationales explicitly present in returned rows; if no row states them, say the history doesn't contain that information.
- Project compact columns (e.g. \`left(body, 400)\`) and use \`LIMIT 20\` to scan cheaply.`;

export const SCRIPT_MEMORY_GUIDANCE = [
  'Query org memory inside `run_script` using the `mem` namespace:',
  '- `await mem.query({ sql })` -> returns `{ rows, truncated, elapsedMs }` (parsed JS object). Read-only PostgreSQL SELECT / WITH over:',
  '  1. `memories(id, scope_key, topic, text, visibility, author_id, source_url, occurred_at, occurred_iso, superseded_by, updated_at, search_tsv)` — curated durable facts and preferences.',
  "  2. `events(id, source_type, container_id, turn_num, seq, role, title, body, author_id, project_id, team, visibility, source_url, occurred_at, occurred_iso, search_tsv)` — unified event log (`source_type = 'thread'`, `container_id = thread_id`, `turn_num = 1-based turn`; `source_type = 'session_summary'` for per-session chronological summaries).",
  '  3. `search_events(p_query, p_source_type default null, p_since_ms default null, p_until_ms default null, p_limit default 20)` — fast indexed FTS returning matching events (same columns as `events` minus `search_tsv`), ordered by relevance then `occurred_at DESC`.',
  '- `await mem.read_history({ thread_id, turn?, search?, offset?, limit?, include_tool_results? })` -> returns the full unclipped turn/thread text as a string.',
  '',
  'When recalling decisions, timelines, reversals, or cross-thread/org history:',
  '- In your first `run_script`, batch 2–5 varied lexical queries in parallel with `Promise.all([mem.query(...), ...])` (e.g. `search_events(...)` with exact terms + synonyms, `memories`, `session_summary`, or `title ILIKE`).',
  "- Read non-thread rows (such as `source_type = 'session_summary'`, where `turn_num` is null and `container_id` is not a thread id) directly from `body`. For `source_type = 'thread'` hits with `turn_num != null`, dedupe by `(container_id, turn_num)`, check `occurred_at DESC, turn_num DESC` for later updates or reversals, and fetch full candidate turns with `Promise.all(threadHits.filter(h => h.source_type === 'thread' && h.turn_num != null).map(h => mem.read_history({ thread_id: h.container_id, turn: h.turn_num })))` whenever exact code, wording, numbers, dates, preferences, or contradictions matter.",
  '- Return only the compact, verified facts/excerpts needed to answer. If no evidence directly supports an answer, state that clearly rather than guessing. Use `memory` to remember, update, or forget durable facts, or for simple topic lookups.',
].join('\n');

/**
 * Creates the read-only mem namespace for run_script: mem.query({ sql }) returning parsed JSON rows
 * and mem.read_history(...) backed by the same ACL-checked thread history reader as direct read_history.
 */
export function memoryScriptNamespace(
  opts: MemorySqlOptions,
  historyReader: ThreadHistoryReader,
): ToolNamespace {
  const queryTool = toolFromDef({
    description:
      'Run a read-only PostgreSQL SELECT/WITH query over memories, events, and search_events(...). Returns JSON { rows, truncated, elapsedMs }.',
    readOnly: true,
    concurrent: true,
    schema: z.object({
      sql: z
        .string()
        .min(1)
        .describe(
          'A single read-only PostgreSQL SELECT or WITH query over the memories and/or events views.',
        ),
    }),
    async run({sql}) {
      const start = performance.now();

      try {
        const res = await runMemorySql(opts, sql);
        opts.onQuery?.({
          elapsedMs: res.elapsedMs,
          rows: res.rows.length,
          truncated: res.truncated,
          ok: true,
        });

        return ok(
          JSON.stringify({
            rows: res.rows,
            truncated: res.truncated,
            elapsedMs: Math.round(res.elapsedMs),
          }),
          `${res.rows.length} rows (${Math.round(res.elapsedMs)}ms)`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        opts.onQuery?.({
          elapsedMs: performance.now() - start,
          rows: 0,
          truncated: false,
          ok: false,
          error: msg,
        });

        return fail(`SQL error: ${msg}`);
      }
    },
  });

  return {
    name: 'mem',
    summary:
      'Org memory SQL queries (mem.query) and full thread history reads (mem.read_history) for script mode',
    tools: {
      query: queryTool,
      read_history: historyTool(() => [], historyReader),
    },
  };
}

export const MEMORY_SQL_GUIDANCE =
  "When recalling decisions, timelines, reversals, or cross-thread/org history, prefer `query_memory` over `memories` and `events` (supports `search_events(...)` FTS, title scans, `source_type = 'session_summary'` chronological scans, date/turn ordering, and joins in one call). Because `events` stores search excerpts, inspect candidate turns in full with `read_history(thread_id, turn)` whenever exact code, wording, numbers, dates, preferences, or contradictions matter. Always check for later updates (`ORDER BY occurred_at DESC, turn_num DESC`), and if no returned evidence directly supports an answer, state that clearly rather than guessing or extrapolating. Use `memory` to remember, update, or forget durable facts, or for simple topic lookups.";

/** Creates the read-only `query_memory` SQL tool for an agent session. */
export function memorySqlTool(opts: MemorySqlOptions): Tool {
  return toolFromDef({
    description: MEMORY_SQL_SCHEMA_DOC,
    concurrent: true,
    schema: z.object({
      sql: z
        .string()
        .min(1)
        .describe(
          'A single read-only PostgreSQL SELECT or WITH query over the `memories` and/or `events` views.',
        ),
    }),
    async run({sql}) {
      const start = performance.now();

      try {
        const res = await runMemorySql(opts, sql);
        opts.onQuery?.({
          elapsedMs: res.elapsedMs,
          rows: res.rows.length,
          truncated: res.truncated,
          ok: true,
        });

        const text = formatRows(res.rows, res.truncated);

        return ok(
          text,
          `${res.rows.length} rows (${Math.round(res.elapsedMs)}ms)`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        opts.onQuery?.({
          elapsedMs: performance.now() - start,
          rows: 0,
          truncated: false,
          ok: false,
          error: msg,
        });

        return fail(`SQL error: ${msg}`);
      }
    },
  });
}
