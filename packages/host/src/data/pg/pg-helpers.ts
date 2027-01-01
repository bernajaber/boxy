import type {Sql, SqlValue} from './sql';

/** Rows per multi-row VALUES insert statement; well under Postgres' 65,535 parameters. */
const CHUNK = 500;
/** Rows per bulk UNNEST insert statement (fixed 5–6 parameters regardless of row count). */
export const UNNEST_CHUNK = 5_000;

/** Formats a JS string array as a Postgres `text[]` literal. */
export function pgTextArray(values: readonly string[]): string {
  return `{${values.map(v => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')}}`;
}

/** Formats a JS nullable integer array as a Postgres `int[]` literal. */
export function pgIntArray(values: readonly (number | null)[]): string {
  return `{${values.map(v => (v === null ? 'NULL' : String(v))).join(',')}}`;
}

/** Inserts `rows` (each `columns.length` values) in as few statements as it can. */
export async function insertRows(
  sql: Sql,
  table: string,
  columns: readonly string[],
  rows: readonly SqlValue[][],
  suffix = '',
): Promise<void> {
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const params: SqlValue[] = [];

    const values = chunk.map(row => {
      const marks = row.map(v => {
        params.push(v);

        return `$${params.length}`;
      });

      return `(${marks.join(', ')})`;
    });

    await sql.query(
      `insert into ${table} (${columns.join(', ')}) values ${values.join(', ')} ${suffix}`,
      params,
    );
  }
}

export const nextVersion = async (sql: Sql): Promise<number> => {
  const rows = await sql.query<{v: string}>(
    "select nextval('versions')::text as v",
  );

  return Number(rows[0]!.v);
};

const UNSAFE_PG_JSON_RE = /\\u(?:0000|d[89a-f][0-9a-f]{2})/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function sanitizePgString(text: string, changed: {value: boolean}): string {
  let out = text;

  if (out.includes('\0')) {
    out = out.replaceAll('\0', '\uFFFD');
  }

  LONE_SURROGATE_RE.lastIndex = 0;

  if (LONE_SURROGATE_RE.test(out)) {
    LONE_SURROGATE_RE.lastIndex = 0;
    out = out.replace(LONE_SURROGATE_RE, '\uFFFD');
  }

  if (out !== text) changed.value = true;

  return out;
}

function sanitizePgValue(value: unknown, changed: {value: boolean}): unknown {
  if (typeof value === 'string') return sanitizePgString(value, changed);

  if (Array.isArray(value)) {
    return value.map(item => sanitizePgValue(item, changed));
  }

  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};

    for (const [k, v] of Object.entries(value)) {
      const nextKey = sanitizePgString(k, changed);
      out[nextKey] = sanitizePgValue(v, changed);
    }

    return out;
  }

  return value;
}

/**
 * Replaces NUL (`\u0000`) and unpaired UTF-16 surrogate (`\ud800`–`\udfff`) escapes in a JSON string with U+FFFD
 * without touching literal `\\u0000` / `\\ud83d` text or valid surrogate pairs.
 * Postgres's `json` type accepts both on insert, but `->>`, `#>`, `::jsonb`, and partial-index predicates over it
 * fail with `unsupported Unicode escape sequence` (NUL) or `invalid input syntax for type json` (lone surrogates).
 */
export function sanitizePgJson(json: string): string {
  if (!json.includes('\\u') || !UNSAFE_PG_JSON_RE.test(json)) return json;

  const changed = {value: false};
  const scrubbed = sanitizePgValue(JSON.parse(json) as unknown, changed);

  return changed.value ? JSON.stringify(scrubbed) : json;
}

/**
 * A row's body as JSON, with NUL and unpaired UTF-16 surrogates in its strings (and keys) saved as U+FFFD.
 * Tool output or sliced text can have NUL (e.g. `git ls-files -z`) or lone surrogates (e.g. an emoji cut in half),
 * and Postgres rejects both when evaluating `->>`, `#>`, `::jsonb`, or partial-index predicates over `json`.
 */
export function bodyJson(value: unknown): string {
  return sanitizePgJson(JSON.stringify(value));
}

/** Default tenant id used by local Postgres databases and single-tenant tests. */
export const LOCAL_ACCOUNT_ID = 'local';
