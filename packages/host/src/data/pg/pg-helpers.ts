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

/** An escaped backslash or a whole surrogate pair, to skip; or NUL or a lone surrogate (half of an emoji cut in two). */
const ESCAPES = /\\\\|\\ud[89ab]..\\ud[c-f]..|\\u0000|\\ud[89a-f]../gi;

/**
 * Replaces NUL (`\u0000`) and lone surrogate (`\ud83d`) escapes in a JSON string with U+FFFD without touching literal
 * `\\u0000` text. Postgres's `json` type accepts both on insert, but `->>` and the indexes over it fail on them.
 */
export function scrubNulJson(json: string): string {
  // Nearly every row is fine, and testing is far cheaper than replacing.
  if (!/\\u(?:0000|d[89a-f])/i.test(json)) return json;

  return json.replace(ESCAPES, escape =>
    escape.length === 6 ? '\uFFFD' : escape,
  );
}

/**
 * A row's body as JSON, with NUL and lone surrogates in its strings (and keys) saved as U+FFFD. Tool output can have
 * NUL (e.g. `git ls-files -z`), and any text can be cut inside an emoji; Postgres refuses or can't read such a row.
 */
export function bodyJson(value: unknown): string {
  return scrubNulJson(JSON.stringify(value));
}

/** Default tenant id used by local Postgres databases and single-tenant tests. */
export const LOCAL_ACCOUNT_ID = 'local';
