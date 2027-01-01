import {MAX_CUSTOM_HEADERS} from '@n8n-werk/protocol';

/** RFC 7230 HTTP header field-name token characters. */
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Framing and hop-by-hop headers that break HTTP transport if overridden. */
const FORBIDDEN_HEADER_NAMES = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
]);

/**
 * Validates and normalizes user-configured HTTP headers.
 * Rejects invalid header names, control characters (CR/LF/NUL), forbidden framing headers,
 * and case-insensitive duplicates.
 */
export function validateCustomHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const entries = Object.entries(headers);

  if (entries.length > MAX_CUSTOM_HEADERS) {
    throw new Error(
      `At most ${MAX_CUSTOM_HEADERS} custom headers are allowed.`,
    );
  }

  const normalized: Record<string, string> = {};
  const seenLower = new Map<string, string>();

  for (const [rawName, rawValue] of entries) {
    const name = rawName.trim();
    const value = rawValue.trim();

    if (!name) {
      throw new Error('Header name cannot be empty.');
    }

    if (!HEADER_NAME_RE.test(name)) {
      throw new Error(
        `Invalid header name "${name}". Use letters, numbers, and standard HTTP token symbols without spaces.`,
      );
    }

    const lower = name.toLowerCase();

    if (FORBIDDEN_HEADER_NAMES.has(lower)) {
      throw new Error(`Header "${name}" cannot be customized.`);
    }

    const existing = seenLower.get(lower);

    if (existing !== undefined) {
      throw new Error(`Duplicate header "${name}" (matches "${existing}").`);
    }

    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);

      if (code === 0x7f || (code < 0x20 && code !== 0x09)) {
        throw new Error(
          `Header "${name}" contains invalid line breaks or control characters.`,
        );
      }

      if (code > 0xff) {
        throw new Error(
          `Header "${name}" contains characters that cannot be sent in HTTP headers (must be ISO-8859-1 / U+0000 to U+00FF).`,
        );
      }
    }

    seenLower.set(lower, name);
    normalized[name] = value;
  }

  return normalized;
}

/**
 * Merges header layers case-insensitively so later layers override earlier ones
 * without producing duplicate-cased keys.
 */
export function mergeHeaders(
  ...layers: (Record<string, string> | undefined)[]
): Record<string, string> {
  const byLower = new Map<string, [string, string]>();

  for (const layer of layers) {
    if (!layer) continue;

    for (const [name, value] of Object.entries(layer)) {
      byLower.set(name.toLowerCase(), [name, value]);
    }
  }

  return Object.fromEntries(byLower.values());
}
