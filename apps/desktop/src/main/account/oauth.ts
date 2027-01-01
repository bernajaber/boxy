import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import {hostname} from 'node:os';

import {oauthCallbackPage} from '@n8n-werk/host';
import {shell} from 'electron';

const SIGN_IN_TIMEOUT_MS = 3 * 60 * 1000;

export class SignInCancelledError extends Error {
  readonly byUser: boolean;

  constructor(byUser = false) {
    super('Sign-in cancelled.');
    this.name = 'SignInCancelledError';
    this.byUser = byUser;
  }
}

export function base64url(buf: Buffer): string {
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function readGhToken(): Promise<string | null> {
  return new Promise(resolve => {
    execFile('gh', ['auth', 'token'], {timeout: 5_000}, (err, stdout) => {
      if (err) {
        resolve(null);

        return;
      }

      const token = stdout.trim();
      resolve(token || null);
    });
  });
}

/** Spins up a one-shot loopback HTTP server on 127.0.0.1, opens `/auth/start` in the system browser, and awaits `?code=`. */
export function runLoopbackAuth(
  base: string,
  challenge: string,
  onCancelHandle: (
    handle: {cancel: (byUser?: boolean) => void} | undefined,
  ) => void,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      onCancelHandle(undefined);
      server.close();
      fn();
    };

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (url.pathname !== '/callback') {
        res.writeHead(404);
        res.end();

        return;
      }

      const code = url.searchParams.get('code');
      const err = url.searchParams.get('error');

      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });

      res.end(
        oauthCallbackPage({
          ok: Boolean(code),
          error: err ?? undefined,
        }),
      );

      if (code) finish(() => resolve(code));
      else
        finish(() =>
          reject(new Error(err || 'Sign-in did not return a code.')),
        );
    });

    const timer = setTimeout(() => {
      finish(() => reject(new Error('Sign-in timed out.')));
    }, SIGN_IN_TIMEOUT_MS);

    onCancelHandle({
      cancel: byUser => finish(() => reject(new SignInCancelledError(byUser))),
    });

    server.on('error', err => finish(() => reject(err)));

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();

      if (!addr || typeof addr === 'string') {
        finish(() => reject(new Error("Couldn't open loopback callback.")));

        return;
      }

      const redirect = `http://127.0.0.1:${addr.port}/callback`;
      const device = `Desktop (${hostname()})`;
      const startUrl = `${base}/auth/start?${new URLSearchParams({
        redirect,
        challenge,
        device,
      })}`;

      void shell.openExternal(startUrl).catch(err => {
        finish(() => reject(err));
      });
    });
  });
}
