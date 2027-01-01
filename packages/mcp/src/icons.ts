import {lookup as dnsLookup} from 'node:dns/promises';
import https from 'node:https';
import {isIP} from 'node:net';

const MAX_PAGE_BYTES = 3_000_000;
const MAX_ICON_BYTES = 200_000;
const TIMEOUT_MS = 8_000;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const PRIVATE_HOST_SUFFIXES = ['.localhost', '.local', '.internal'];
const NATIVE_FETCH = globalThis.fetch;

export type LookupFn = (
  hostname: string,
) => Promise<readonly {address: string; family: number}[]>;

const defaultLookup: LookupFn = hostname =>
  dnsLookup(hostname, {all: true, verbatim: true});

function isPublicHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();

  if (
    !host ||
    !host.includes('.') ||
    host === 'localhost' ||
    /^[\d.]+$/.test(host) ||
    host.includes(':') ||
    host.startsWith('[') ||
    PRIVATE_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))
  ) {
    return false;
  }

  return true;
}

/** Public HTTPS URL only: blocks cleartext HTTP, loopback, IP literals, and internal hostnames. */
export function isPublicHttpsUrl(src: string): boolean {
  try {
    const {protocol, hostname} = new URL(src);

    return protocol === 'https:' && isPublicHostname(hostname);
  } catch {
    return false;
  }
}

function isPublicIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);

  if (
    parts.length !== 4 ||
    parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return false;
  }

  const [a, b, c] = parts as [number, number, number, number];

  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return false; // Link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return false; // RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return false; // Benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3

  return true;
}

function parseIpv6Groups(ip: string): number[] | null {
  const withoutZone = ip.split('%')[0] ?? ip;
  const lower = withoutZone.toLowerCase();
  const [leftRaw, rightRaw, extra] = lower.split('::');
  if (extra !== undefined) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return null;

      if (tok.includes('.')) {
        if (i !== tokens.length - 1 || isIP(tok) !== 4) return null;
        const octets = tok.split('.').map(Number);
        const [o0, o1, o2, o3] = octets as [number, number, number, number];
        out.push((o0 << 8) | o1, (o2 << 8) | o3);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }

    return out;
  };

  const left = parseSide(leftRaw ?? '');
  const right = rightRaw !== undefined ? parseSide(rightRaw) : [];
  if (!left || !right) return null;

  if (rightRaw === undefined) return left.length === 8 ? left : null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/** True only for globally routable IPv4 or IPv6 addresses (blocks loopback, private, link-local, metadata). */
export function isPublicIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isPublicIpv4(ip);
  if (version !== 6) return false;

  const groups = parseIpv6Groups(ip);
  if (!groups) return false;

  const g0 = groups[0] ?? 0;
  const g1 = groups[1] ?? 0;
  const g5 = groups[5] ?? 0;
  const g6 = groups[6] ?? 0;
  const g7 = groups[7] ?? 0;

  // :: (unspecified) and ::1 (loopback)
  if (groups.slice(0, 7).every(g => g === 0) && g7 <= 1) return false;

  // IPv4-mapped ::ffff:0:0/96 or NAT64 64:ff9b::/96
  const isV4Mapped = groups.slice(0, 5).every(g => g === 0) && g5 === 0xffff;
  const isNat64 =
    g0 === 0x0064 && g1 === 0xff9b && groups.slice(2, 6).every(g => g === 0);

  if (isV4Mapped || isNat64) {
    return isPublicIpv4(`${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`);
  }

  if ((g0 & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
  if ((g0 & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((g0 & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if (g0 === 0x2001 && g1 === 0x0db8) return false; // documentation

  return true;
}

/**
 * The site behind an MCP endpoint: `mcp.posthog.com` → `posthog.com`. Endpoints rarely serve icons
 * themselves, and many answer every path with 401.
 */
export function siteOf(url: string): string | undefined {
  let host: string;

  try {
    host = new URL(url).hostname;
  } catch {
    return undefined;
  }

  if (!isPublicHostname(host)) return undefined;
  const labels = host.split('.');
  // Second-level registries like co.uk or com.au keep one more label.
  const keep =
    labels.length > 2 &&
    (labels.at(-1)?.length ?? 0) === 2 &&
    (labels.at(-2)?.length ?? 0) <= 3
      ? 3
      : 2;

  return labels.slice(-keep).join('.');
}

export interface McpServerIcon {
  src: string;
  mimeType?: string;
  sizes?: readonly string[];
  theme?: 'light' | 'dark';
}

const DATA_IMAGE_RE = /^data:image\/[a-z0-9.+-]+(?:;[a-z0-9.=+-]+)*,/i;
const MAX_DATA_URL_CHARS = Math.ceil(MAX_ICON_BYTES * 1.4);

function isSafeImageDataUrl(src: string): boolean {
  return src.length <= MAX_DATA_URL_CHARS && DATA_IMAGE_RE.test(src);
}

/** Picks usable icon srcs from an MCP server's declared `serverInfo.icons`, ordered best-first. */
export function pickServerIcons(
  icons: readonly McpServerIcon[] | undefined,
): string[] {
  if (!icons?.length) return [];

  const candidates = icons.flatMap(icon => {
    const src = icon.src?.trim();
    if (!src || (!isSafeImageDataUrl(src) && !isPublicHttpsUrl(src))) return [];

    const svg =
      icon.mimeType === 'image/svg+xml' ||
      /^data:image\/svg\+xml/i.test(src) ||
      /\.svg(\?|$)/i.test(src);

    const sizes = (icon.sizes ?? []).flatMap(s =>
      s.toLowerCase() === 'any'
        ? [128]
        : s.split(/\s+/).map(part => Number.parseInt(part, 10) || 0),
    );

    const size = Math.max(0, ...sizes);
    let score = 0;
    if (svg) score = 3;
    else if (size >= 64 && size <= 256) score = 2;
    else if (size >= 32) score = 1;
    // Prefer unthemed or light icons, which sit cleanly on our light logo tiles.
    const themeRank = icon.theme === 'dark' ? 0 : 1;

    return [{src, score, themeRank, size}];
  });

  candidates.sort(
    (a, b) =>
      b.score - a.score ||
      b.themeRank - a.themeRank ||
      Math.abs(a.size - 128) - Math.abs(b.size - 128),
  );

  return [...new Set(candidates.map(c => c.src))];
}

/** Finds and caches a logo for each site or icon URL, as a data URL a renderer can show without loading remote images. */
export class IconFinder {
  private readonly icons = new Map<string, string | null>();
  private readonly finding = new Set<string>();

  constructor(
    private readonly onFound: () => void,
    private readonly fetchFn?: typeof fetch,
    private readonly lookupFn?: LookupFn,
  ) {}

  /** The site's icon if it's known; otherwise starts looking and calls `onFound` once there's one. */
  get(url: string): string | undefined {
    const site = siteOf(url);
    if (!site) return undefined;
    if (this.icons.has(site)) return this.icons.get(site) ?? undefined;

    if (!this.finding.has(site)) {
      this.finding.add(site);
      void findIcon(site, this.fetchFn, this.lookupFn)
        .catch(() => null)
        .then(icon => {
          this.icons.set(site, icon);
          this.finding.delete(site);
          if (icon) this.onFound();
        });
    }

    return undefined;
  }

  /**
   * Resolves the first usable icon from a prioritized list of srcs (safe `data:image/` URIs
   * return immediately; public `https:` URLs are fetched in order and cached).
   */
  getImages(srcs: readonly string[]): string | undefined {
    const usable = srcs
      .map(s => s.trim())
      .filter(s => isSafeImageDataUrl(s) || isPublicHttpsUrl(s));

    const first = usable[0];
    if (!first) return undefined;
    // If the top candidate is already a safe data URI, return it synchronously.
    if (isSafeImageDataUrl(first)) return first;

    const key = `imgs:${usable.join('\n')}`;
    if (this.icons.has(key)) return this.icons.get(key) ?? undefined;

    if (!this.finding.has(key)) {
      this.finding.add(key);
      void findFirstImage(usable, this.fetchFn, this.lookupFn)
        .catch(() => null)
        .then(icon => {
          this.icons.set(key, icon);
          this.finding.delete(key);
          if (icon) this.onFound();
        });
    }

    return undefined;
  }
}

async function findFirstImage(
  candidates: readonly string[],
  fetchFn?: typeof fetch,
  lookupFn?: LookupFn,
): Promise<string | null> {
  for (const candidate of candidates) {
    if (isSafeImageDataUrl(candidate)) return candidate;
    if (!isPublicHttpsUrl(candidate)) continue;
    const icon = await fetchImage(candidate, fetchFn, lookupFn).catch(
      () => null,
    );

    if (icon) return icon;
  }

  return null;
}

async function findIcon(
  site: string,
  fetchFn?: typeof fetch,
  lookupFn?: LookupFn,
): Promise<string | null> {
  const home = `https://${site}/`;
  const page = await fetchPage(home, fetchFn, lookupFn).catch(() => ({
    html: '',
    url: home,
  }));

  const safePageUrl = isPublicHttpsUrl(page.url) ? page.url : home;
  const finalFavicon = new URL('/favicon.ico', safePageUrl).href;
  const homeFavicon = new URL('/favicon.ico', home).href;
  const candidates = [
    ...new Set([
      ...iconLinks(page.html, safePageUrl),
      finalFavicon,
      ...(homeFavicon !== finalFavicon ? [homeFavicon] : []),
    ]),
  ];

  return findFirstImage(candidates, fetchFn, lookupFn);
}

/** Icons a page declares, best first: large touch icons, then SVG, then the rest by size. */
export function iconLinks(html: string, base: string): string[] {
  const links = [...html.matchAll(/<link\b[^>]*>/gi)].flatMap(([tag]) => {
    const rel = attr(tag, 'rel')?.toLowerCase() ?? '';
    const href = attr(tag, 'href');
    if (
      !href ||
      !/\b(icon|apple-touch-icon)\b/.test(rel) ||
      /mask-icon/.test(rel)
    )
      return [];
    let url: string;

    try {
      url = new URL(href, base).href;
    } catch {
      return [];
    }

    const size = Math.max(
      0,
      ...(attr(tag, 'sizes') ?? '')
        .split(/\s+/)
        .map(s => Number.parseInt(s, 10) || 0),
    );

    const svg =
      attr(tag, 'type') === 'image/svg+xml' || /\.svg(\?|$)/i.test(href);

    const touch = rel.includes('apple-touch-icon');
    // Big enough to look sharp at 36px on a retina screen, without fetching a huge file.
    let score = 0;
    if (touch && size >= 64 && size <= 256) score = 3;
    else if (svg) score = 2;
    else if (size >= 32) score = 1;

    return [{url, score, size}];
  });

  links.sort(
    (a, b) =>
      b.score - a.score || Math.abs(a.size - 128) - Math.abs(b.size - 128),
  );

  return links.map(l => l.url);
}

function attr(tag: string, name: string): string | undefined {
  const match = tag.match(
    new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'),
  );

  return match ? (match[1] ?? match[2] ?? match[3]) : undefined;
}

interface PublicResponse {
  ok: boolean;
  url: string;
  contentType: string;
  body: Uint8Array | null;
}

async function lookupWithinSignal(
  lookup: LookupFn,
  hostname: string,
  signal: AbortSignal,
): Promise<readonly {address: string; family: number}[]> {
  if (signal.aborted) return [];

  return new Promise(resolve => {
    const onAbort = () => resolve([]);
    signal.addEventListener('abort', onAbort, {once: true});

    void lookup(hostname)
      .then(addrs => {
        signal.removeEventListener('abort', onAbort);
        resolve(signal.aborted ? [] : addrs);
      })
      .catch(() => {
        signal.removeEventListener('abort', onAbort);
        resolve([]);
      });
  });
}

/**
 * Fetches a public HTTPS URL while enforcing one wall-clock deadline across DNS, redirects,
 * connection, and body reading, and pinning the TCP connection to DNS-validated public IPs.
 */
async function fetchPublicHttps(
  url: string,
  opts: {
    maxBytes: number;
    truncate: boolean;
    acceptContentType: (contentType: string) => boolean;
    fetchFn?: typeof fetch;
    lookupFn?: LookupFn;
  },
): Promise<PublicResponse | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const {signal} = controller;
  let currentUrl = url;

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (signal.aborted || !isPublicHttpsUrl(currentUrl)) return null;

      const customFetch =
        opts.fetchFn ??
        (globalThis.fetch !== NATIVE_FETCH ? globalThis.fetch : undefined);

      if (customFetch) {
        if (opts.lookupFn) {
          const addrs = await lookupWithinSignal(
            opts.lookupFn,
            new URL(currentUrl).hostname,
            signal,
          );

          if (addrs.length === 0 || addrs.some(a => !isPublicIp(a.address)))
            return null;
        }

        const res = await customFetch(currentUrl, {
          signal,
          redirect: 'manual',
          credentials: 'omit',
        });

        const location = res.headers.get('location');

        if (REDIRECT_STATUSES.has(res.status) && location) {
          await res.body?.cancel().catch(() => {});

          try {
            currentUrl = new URL(location, currentUrl).href;
          } catch {
            return null;
          }

          continue;
        }

        const finalUrl =
          res.url && isPublicHttpsUrl(res.url) ? res.url : currentUrl;

        const contentType = res.headers.get('content-type') ?? '';

        if (!res.ok || !opts.acceptContentType(contentType)) {
          await res.body?.cancel().catch(() => {});

          return {ok: false, url: finalUrl, contentType, body: null};
        }

        const body = await readLimited(res, opts.maxBytes, opts.truncate);

        return {ok: true, url: finalUrl, contentType, body};
      }

      const parsed = new URL(currentUrl);
      const lookup = opts.lookupFn ?? defaultLookup;
      const addrs = await lookupWithinSignal(lookup, parsed.hostname, signal);
      if (addrs.length === 0 || addrs.some(a => !isPublicIp(a.address)))
        return null;

      const hopResult = await requestPinnedHttps(parsed, addrs, {
        signal,
        maxBytes: opts.maxBytes,
        truncate: opts.truncate,
        acceptContentType: opts.acceptContentType,
      });

      if (hopResult.redirectTo) {
        try {
          currentUrl = new URL(hopResult.redirectTo, currentUrl).href;
        } catch {
          return null;
        }

        continue;
      }

      return hopResult.response;
    }

    return null;
  } finally {
    clearTimeout(timer);
  }
}

function requestPinnedHttps(
  parsed: URL,
  addrs: readonly {address: string; family: number}[],
  opts: {
    signal: AbortSignal;
    maxBytes: number;
    truncate: boolean;
    acceptContentType: (contentType: string) => boolean;
  },
): Promise<{redirectTo?: string; response: PublicResponse | null}> {
  return new Promise(resolve => {
    if (opts.signal.aborted) {
      resolve({response: null});

      return;
    }

    let settled = false;

    const finish = (result: {
      redirectTo?: string;
      response: PublicResponse | null;
    }) => {
      if (settled) return;
      settled = true;
      opts.signal.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const onAbort = () => {
      req.destroy();
      finish({response: null});
    };

    const req = https.request(
      {
        protocol: 'https:',
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        servername: parsed.hostname,
        signal: opts.signal,
        headers: {
          'user-agent': 'n8n-werk-icon-finder',
          accept: '*/*',
        },
        lookup: (_host, lookupOpts, cb) => {
          const allAddrs = addrs.map(a => ({
            address: a.address,
            family: a.family,
          }));

          if (typeof lookupOpts === 'object' && lookupOpts?.all) {
            cb(null, allAddrs);
          } else {
            const preferred =
              typeof lookupOpts === 'object' && lookupOpts?.family
                ? allAddrs.find(a => a.family === lookupOpts.family)
                : undefined;

            const chosen = preferred ?? allAddrs[0];
            if (!chosen) cb(new Error('No public addresses'), '', 0);
            else cb(null, chosen.address, chosen.family);
          }
        },
      },
      res => {
        const status = res.statusCode ?? 0;
        const location =
          typeof res.headers.location === 'string'
            ? res.headers.location
            : undefined;

        if (REDIRECT_STATUSES.has(status) && location) {
          res.destroy();
          finish({redirectTo: location, response: null});

          return;
        }

        const contentType =
          typeof res.headers['content-type'] === 'string'
            ? res.headers['content-type']
            : '';

        const ok = status >= 200 && status < 300;

        if (!ok || !opts.acceptContentType(contentType)) {
          res.destroy();
          finish({
            response: {ok: false, url: parsed.href, contentType, body: null},
          });

          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;

        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          total += chunk.length;

          if (total > opts.maxBytes) {
            res.destroy();
            finish({
              response: {
                ok: true,
                url: parsed.href,
                contentType,
                body: opts.truncate ? Buffer.concat(chunks) : null,
              },
            });
          }
        });

        res.on('end', () => {
          finish({
            response: {
              ok: true,
              url: parsed.href,
              contentType,
              body: Buffer.concat(chunks),
            },
          });
        });

        res.on('error', () => finish({response: null}));
      },
    );

    opts.signal.addEventListener('abort', onAbort, {once: true});
    req.on('error', () => finish({response: null}));
    req.end();
  });
}

async function fetchPage(
  url: string,
  fetchFn?: typeof fetch,
  lookupFn?: LookupFn,
): Promise<{html: string; url: string}> {
  const res = await fetchPublicHttps(url, {
    maxBytes: MAX_PAGE_BYTES,
    truncate: true,
    acceptContentType: ct => ct.includes('html'),
    fetchFn,
    lookupFn,
  });

  if (!res) return {html: '', url};

  return {
    html: res.body ? new TextDecoder().decode(res.body) : '',
    url: res.url,
  };
}

async function fetchImage(
  url: string,
  fetchFn?: typeof fetch,
  lookupFn?: LookupFn,
): Promise<string | null> {
  const res = await fetchPublicHttps(url, {
    maxBytes: MAX_ICON_BYTES,
    truncate: false,
    acceptContentType: ct =>
      (ct.split(';')[0]?.trim() ?? '').startsWith('image/'),
    fetchFn,
    lookupFn,
  });

  if (!res?.ok || !res.body || res.body.length === 0) return null;
  const type = res.contentType.split(';')[0]?.trim() ?? '';

  return `data:${type};base64,${Buffer.from(res.body).toString('base64')}`;
}

/** The body, or null past `max` bytes; with `truncate`, the first `max` bytes (a cut-off page still holds its <head>). */
async function readLimited(
  res: Response,
  max: number,
  truncate = false,
): Promise<Uint8Array | null> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;

    if (total > max) {
      await reader.cancel();
      if (!truncate) return null;
      break;
    }
  }

  return Buffer.concat(chunks);
}
