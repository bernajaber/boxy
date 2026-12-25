import {spawn} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {createServer} from 'node:http';
import {hostname} from 'node:os';
import {join} from 'node:path';

import {oauthCallbackPage} from '@n8n-werk/host';
import {API_ROUTES} from '@n8n-werk/protocol/constants';

/** The account server the app signs in to by default (its `DEFAULT_SERVER_URL`). */
const DEFAULT_SERVER_URL = 'https://n8n-loop-804240560056.europe-west1.run.app';

/** How long the browser has to finish signing in. */
const SIGN_IN_TIMEOUT_MS = 3 * 60 * 1000;

const SESSION_FILE = 'cli-session.json';

/** What `boxy login` keeps in `<dataDir>/cli-session.json`: what `signedInAccount` reads, and who it is. */
interface CliSession {
  serverUrl: string;
  token: string;
  email: string;
  name?: string;
  accountId: string;
  sessionId: string;
}

export interface LoginIo {
  write: (text: string) => void;
  env?: NodeJS.ProcessEnv;
  /** Opens the sign-in page; the system browser by default. */
  open?: (url: string) => void;
  fetch?: typeof fetch;
}

const base64url = (buf: Buffer) =>
  buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

function normalizeServerUrl(raw: string): string {
  const url = new URL(raw.trim().replace(/\/+$/, ''));
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error('The server URL must start with http:// or https://.');

  return url.origin + url.pathname.replace(/\/+$/, '');
}

function openInBrowser(url: string): void {
  const [command, ...args] =
    process.platform === 'darwin'
      ? ['open', url]
      : process.platform === 'win32'
        ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
        : ['xdg-open', url];

  spawn(command!, args, {stdio: 'ignore', detached: true, windowsHide: true})
    .on('error', () => {})
    .unref();
}

/**
 * Waits for the account server to send the browser back to a one-shot page on 127.0.0.1 with `?code=`, as the app's
 * sign-in does; `start` gets the page's address once it listens.
 */
function loopbackCode(start: (redirect: string) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (url.pathname !== '/callback') {
        res.writeHead(404).end();

        return;
      }

      const code = url.searchParams.get('code');
      const error = url.searchParams.get('error');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });

      res.end(
        oauthCallbackPage({
          ok: Boolean(code),
          error: error ?? undefined,
          returnTo: 'the terminal',
        }),
      );

      finish(() =>
        code
          ? resolve(code)
          : reject(new Error(error || 'Sign-in did not return a code.')),
      );
    });

    const timer = setTimeout(
      () => finish(() => reject(new Error('Sign-in timed out.'))),
      SIGN_IN_TIMEOUT_MS,
    );

    let settled = false;

    function finish(fn: () => void) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.close();
      fn();
    }

    server.on('error', err => finish(() => reject(err)));
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address !== 'string')
        start(`http://127.0.0.1:${address.port}/callback`);
    });
  });
}

function readSession(dataDir: string): Partial<CliSession> | undefined {
  try {
    return JSON.parse(readFileSync(join(dataDir, SESSION_FILE), 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * `boxy login`: signs in to the account the way the app does (a PKCE sign-in in the browser, back to 127.0.0.1, then
 * `/auth/token`) and saves the session in `<dataDir>/cli-session.json`, readable only by the user.
 */
export async function login(
  dataDir: string,
  server: string | undefined,
  {
    write,
    env = process.env,
    open = openInBrowser,
    fetch: fetchFn = fetch,
  }: LoginIo,
): Promise<number> {
  const base = normalizeServerUrl(
    server ??
      env.N8N_WERK_ACCOUNT_SERVER ??
      env.N8N_LOOP_ACCOUNT_SERVER ??
      readSession(dataDir)?.serverUrl ??
      DEFAULT_SERVER_URL,
  );

  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());

  const code = await loopbackCode(redirect => {
    const url = `${base}/auth/start?${new URLSearchParams({
      redirect,
      challenge,
      device: `CLI (${hostname()})`,
    })}`;

    write(
      `Opening your browser to sign in. If it doesn't open, go to:\n  ${url}\n`,
    );

    open(url);
  });

  const res = await fetchFn(`${base}/auth/token`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({code, verifier}),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(
      `Sign-in failed (${res.status})${text ? `: ${text}` : ''}.`,
    );
  }

  const payload = (await res.json()) as {
    token: string;
    account: {id: string; email: string; name?: string};
    session: {id: string};
  };

  const session: CliSession = {
    serverUrl: base,
    token: payload.token,
    email: payload.account.email,
    ...(payload.account.name && {name: payload.account.name}),
    accountId: payload.account.id,
    sessionId: payload.session.id,
  };

  const file = join(dataDir, SESSION_FILE);
  mkdirSync(dataDir, {recursive: true});
  writeFileSync(file, JSON.stringify(session, null, 2), {mode: 0o600});
  chmodSync(file, 0o600);

  write(`Signed in as ${session.email}.\n`);

  return 0;
}

/** `boxy logout`: ends the session `boxy login` saved, on the server too when it's reachable. */
export async function logout(
  dataDir: string,
  {write, fetch: fetchFn = fetch}: LoginIo,
): Promise<number> {
  const session = readSession(dataDir);

  if (!session?.token || !session.serverUrl) {
    write('Not signed in with boxy login.\n');

    return 0;
  }

  await fetchFn(`${session.serverUrl}${API_ROUTES.signOut}`, {
    method: 'POST',
    headers: {authorization: `Bearer ${session.token}`},
  }).catch(() => {});

  rmSync(join(dataDir, SESSION_FILE), {force: true});
  write(`Signed out${session.email ? ` of ${session.email}` : ''}.\n`);

  return 0;
}
