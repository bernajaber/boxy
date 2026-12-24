import {
  LOOP_SCHEME_PREFIX,
  WERK_SCHEME_PREFIX,
} from '@n8n-werk/protocol/constants';
import type {McpInstallRequest} from '@n8n-werk/protocol/host-api/ipc';
import type {App} from 'electron';

const MAX_URL_LENGTH = 2048;
const MAX_NAME_LENGTH = 40;
const MCP_INSTALL_PREFIXES = [
  'boxy://mcp/install',
  `${WERK_SCHEME_PREFIX}mcp/install`,
  `${LOOP_SCHEME_PREFIX}mcp/install`,
] as const;

function hasMcpInstallPrefix(link: string): boolean {
  const lower = link.toLowerCase();

  return MCP_INSTALL_PREFIXES.some(
    prefix =>
      lower === prefix ||
      lower.startsWith(`${prefix}?`) ||
      lower.startsWith(`${prefix}/`) ||
      lower.startsWith(`${prefix}#`),
  );
}

function stripControlChars(value: string): string {
  let out = '';

  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f) out += ch;
  }

  return out;
}

function sanitizeName(value: string): string {
  return stripControlChars(value)
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_NAME_LENGTH)
    .replace(/-+$/g, '');
}

/**
 * Parses and validates a `werk://mcp/install?name=<slug>&url=<encodedServerUrl>`
 * (or legacy `loop://mcp/install`) deep link. Only `http:` and `https:` server
 * URLs without embedded credentials are accepted; invalid links return `null`.
 */
export function parseMcpInstallLink(link: string): McpInstallRequest | null {
  if (!hasMcpInstallPrefix(link)) return null;

  let parsed: URL;

  try {
    parsed = new URL(link);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'werk:' && parsed.protocol !== 'loop:') return null;
  if (parsed.hostname.toLowerCase() !== 'mcp') return null;
  if (parsed.pathname !== '/install' && parsed.pathname !== '/install/')
    return null;

  const rawUrl = parsed.searchParams.get('url')?.trim();

  if (
    !rawUrl ||
    rawUrl.length > MAX_URL_LENGTH ||
    /[\s\\]/.test(rawUrl) ||
    stripControlChars(rawUrl) !== rawUrl ||
    rawUrl.includes('${')
  ) {
    return null;
  }

  let target: URL;

  try {
    target = new URL(rawUrl);
  } catch {
    return null;
  }

  if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
  if (!target.hostname || target.username || target.password) return null;

  const rawName = sanitizeName(parsed.searchParams.get('name') ?? '');
  const name = rawName || sanitizeName(target.hostname);

  return {name, url: rawUrl};
}

// Hold the latest valid deep link until the renderer mounts and claims it, including on cold start.
let pending: McpInstallRequest | undefined;

export function takePendingMcpInstall(): McpInstallRequest | null {
  const request = pending;
  pending = undefined;

  return request ?? null;
}

/** macOS delivers open-url before ready. Windows and Linux launch another copy with the URL in argv. */
export function registerMcpInstalls(
  app: App,
  argv: string[],
  onInstall: (request: McpInstallRequest) => void,
): void {
  const receive = (args: string[]) => {
    for (const arg of args) {
      const request = parseMcpInstallLink(arg);

      if (request) {
        pending = request;
        onInstall(request);

        return;
      }
    }
  };

  app.on('open-url', (event, url) => {
    if (!hasMcpInstallPrefix(url)) return;
    event.preventDefault();
    receive([url]);
  });

  app.on('second-instance', (_event, args) => receive(args));
  receive(argv);
}
