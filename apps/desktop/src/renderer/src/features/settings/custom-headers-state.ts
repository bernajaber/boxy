import {MAX_CUSTOM_HEADERS} from '@n8n-werk/protocol';

export interface HeaderRow {
  id: number;
  key: string;
  value: string;
}

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN_HEADER_NAMES = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
]);

let nextRowId = 1;

export function emptyHeaderRow(): HeaderRow {
  return {id: nextRowId++, key: '', value: ''};
}

export function initialHeaderRows(
  headers?: Record<string, string>,
): HeaderRow[] {
  const entries = Object.entries(headers ?? {});
  if (entries.length === 0) return [emptyHeaderRow()];

  return entries.map(([key, value]) => ({id: nextRowId++, key, value}));
}

/**
 * Validates header rows from the UI and returns either a normalized header map
 * or a user-facing validation error message.
 */
export function parseHeaderRows(
  rows: HeaderRow[],
): {ok: true; headers: Record<string, string>} | {ok: false; error: string} {
  const headers: Record<string, string> = {};
  const seenLower = new Map<string, string>();
  let count = 0;

  for (const row of rows) {
    const name = row.key.trim();
    const value = row.value.trim();

    if (!name && !value) continue;

    if (!name) {
      return {ok: false, error: 'Enter a header name for every value.'};
    }

    if (!HEADER_NAME_RE.test(name)) {
      return {
        ok: false,
        error: `Invalid header name "${name}". Use letters, numbers, and standard HTTP token symbols without spaces.`,
      };
    }

    const lower = name.toLowerCase();

    if (FORBIDDEN_HEADER_NAMES.has(lower)) {
      return {ok: false, error: `Header "${name}" cannot be customized.`};
    }

    const existing = seenLower.get(lower);

    if (existing !== undefined) {
      return {
        ok: false,
        error: `Duplicate header "${name}" (matches "${existing}").`,
      };
    }

    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);

      if (code === 0x7f || (code < 0x20 && code !== 0x09)) {
        return {
          ok: false,
          error: `Header "${name}" contains invalid line breaks or control characters.`,
        };
      }

      if (code > 0xff) {
        return {
          ok: false,
          error: `Header "${name}" contains characters that cannot be sent in HTTP headers (must be ISO-8859-1 / U+0000 to U+00FF).`,
        };
      }
    }

    count += 1;

    if (count > MAX_CUSTOM_HEADERS) {
      return {
        ok: false,
        error: `At most ${MAX_CUSTOM_HEADERS} custom headers are allowed.`,
      };
    }

    seenLower.set(lower, name);
    headers[name] = value;
  }

  return {ok: true, headers};
}
