import {
  fail,
  historyTool,
  ok,
  toolFromDef,
  type ThreadHistoryReader,
  type ToolNamespace,
} from '@n8n-werk/core';
import {z} from 'zod';

import type {Sql} from '../data/pg/sql';

const MAX_ROWS = 100;
const STATEMENT_TIMEOUT_MS = 3_000;

/**
 * Identifiers refused before a query is sent, so the model hears why. It's no boundary: what a query can reach is up to
 * the role it logs in as (`Sql.queryAsReader`).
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
  /** The account whose memory a query sees. Default `'local'`. */
  accountId?: string;
  /**
   * Optional allowed visibility tags (e.g. `['org', 'team:agent']`).
   * Enforced at the Postgres layer inside `memory_api.*` views.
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
 * Table and privilege isolation is enforced by PostgreSQL itself: the query logs in as `loop_memory_reader`, which has
 * rights on the `memory_api` schema only.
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

/** Executes a validated read-only SQL query, logged in as the restricted reader role (`Sql.queryAsReader`). */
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

  const rows = await opts.sql.queryAsReader(
    `select * from (${cleaned}\n) as _q limit ${MAX_ROWS + 1}`,
    {accountId, visibilities: visCsv, timeoutMs},
  );

  const elapsedMs = performance.now() - start;
  const truncated = rows.length > MAX_ROWS;

  return {
    rows: truncated ? rows.slice(0, MAX_ROWS) : rows,
    truncated,
    elapsedMs,
  };
}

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
 * and mem.read_history(...) backed by the ACL-checked thread history reader.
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
      'Org memory SQL queries (mem.query) and full thread history reads (mem.read_history)',
    tools: {
      query: queryTool,
      read_history: historyTool(() => [], historyReader),
    },
  };
}
