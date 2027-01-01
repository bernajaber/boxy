/**
 * What crosses a JSON transport (HTTP calls, server-sent events) between a client and the host. Electron IPC and a
 * `MessagePort` carry values by structured clone and need none of this; JSON drops binary data and loses the version
 * check, so both are added here.
 */

/**
 * The version of the `HostApi` contract. Raise it when a change would break a client built against the previous one
 * (a call removed or renamed, an argument or result reshaped), and raise {@link MIN_CLIENT_API_VERSION} with it when
 * the host can no longer serve older clients.
 */
export const HOST_API_VERSION = 3;

/** The oldest client contract the host still serves. 3: Project renamed to Workspace and Workspace snapshot renamed to AppState. */
export const MIN_CLIENT_API_VERSION = 3;

/** The header a client sends its contract version in, and the host answers with its own. */
export const API_VERSION_HEADER = 'x-n8n-loop-api';

/** What the host answers a client that is too old (HTTP 426 Upgrade Required). */
export const OUTDATED_CLIENT_MESSAGE =
  'This version of Boxy is too old for the host. Update the app to keep going.';

/** What a client reports when a remote host is running an older contract version than this client supports. */
export const OUTDATED_HOST_MESSAGE =
  'The remote host is running an older version of Boxy. Update the host to keep going.';

/** Why the host refuses a client's contract version, or null when it serves it. */
export function refuseClientVersion(
  header: string | string[] | null | undefined,
): string | null {
  const version = Number(Array.isArray(header) ? header[0] : header);

  return Number.isInteger(version) && version >= MIN_CLIENT_API_VERSION
    ? null
    : OUTDATED_CLIENT_MESSAGE;
}

/**
 * Why a client refuses a remote host's contract version, or null when it is compatible (or absent in unit mocks).
 */
export function refuseHostVersion(
  header: string | string[] | null | undefined,
): string | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (raw == null || raw === '') return null;
  const version = Number(raw);

  return Number.isInteger(version) && version >= MIN_CLIENT_API_VERSION
    ? null
    : OUTDATED_HOST_MESSAGE;
}

/** The tag a byte array is written under; no other value the host sends has this key. */
const BYTES = '$bytes';

// btoa and atob, which browsers and Node both have: the protocol package runs in either.
const toBase64 = (bytes: Uint8Array): string => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));

  return btoa(binary);
};

const fromBase64 = (text: string): Uint8Array => {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

  return bytes;
};

/** A value made safe for JSON: byte arrays (and Buffers) become `{$bytes: base64}`. Everything else is kept as is. */
export function encodeWire(value: unknown): unknown {
  if (value instanceof Uint8Array) return {[BYTES]: toBase64(value)};
  if (Array.isArray(value)) return value.map(encodeWire);

  if (value && typeof value === 'object' && isPlain(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = encodeWire(v);

    return out;
  }

  return value;
}

/** The inverse of {@link encodeWire}, run on parsed JSON before the schema sees it. */
export function decodeWire(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeWire);

  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.includes('__proto__')) throw new Error('Unsafe wire object key.');
    if (
      keys.length === 1 &&
      keys[0] === BYTES &&
      typeof record[BYTES] === 'string'
    )
      return fromBase64(record[BYTES]);
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = decodeWire(record[k]);

    return out;
  }

  return value;
}

function isPlain(value: object): boolean {
  const proto = Object.getPrototypeOf(value) as unknown;

  return proto === Object.prototype || proto === null;
}
