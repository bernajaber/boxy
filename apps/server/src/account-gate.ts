import {setTimeout as sleep} from 'node:timers/promises';

import {
  isSafeSyncBlobKey,
  JSON_ONLY_STORAGE_RPC_OPS,
  serializeStorageRpcError,
  STORAGE_RPC_PATH,
  SYNC_EVENTS_PATH,
  SYNC_MAX_BLOB_BATCH_BYTES,
  SYNC_MAX_BLOB_BYTES,
  SYNC_MAX_THREAD_BATCH_BYTES,
  type StorageSnapshot,
  type SyncBlobBatch,
  type SyncMeta,
  type SyncThreadBatch,
} from '@n8n-werk/host';
import {API_ROUTES} from '@n8n-werk/protocol/constants';
import {
  API_VERSION_HEADER,
  decodeWire,
  encodeWire,
  HOST_API_VERSION,
} from '@n8n-werk/protocol/host-api/wire';
import {
  type BoxExecOptions,
  CLOUD_PROVIDER_EXEC_STREAM_PATH,
  CLOUD_PROVIDER_PTY_KILL_PATH,
  CLOUD_PROVIDER_PTY_OPEN_PATH,
  CLOUD_PROVIDER_PTY_RESIZE_PATH,
  CLOUD_PROVIDER_PTY_WRITE_PATH,
  CLOUD_PROVIDER_RPC_PATH,
  serializeCloudProviderError,
} from '@n8n-werk/sandbox';

import type {AccountHosts} from './account-hosts';
import type {AccountDirectory} from './accounts';
import type {Gate} from './http';
import {
  assertSameOriginMutation,
  clearSessionCookieHeaders,
  HttpError,
  readForm,
  readJson,
  readRawBody,
  redirect,
  requestToken,
  send,
  sendHtml,
  sendRawJson,
  sessionCookieHeader,
} from './respond';
import {type SignIn, SignInError} from './sign-in';

const BUSY_WAIT_MS = 15_000;

/** Caps concurrent bulk sync writes so background uploads never starve live chat RPCs on the shared pool. */
function createSemaphore(limit: number) {
  let active = 0;
  const queue: (() => void)[] = [];

  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>(resolve => queue.push(resolve));
    }

    active++;

    try {
      return await fn();
    } finally {
      active--;
      const next = queue.shift();
      if (next) next();
    }
  };
}

/**
 * Accounts: people sign in (Google, or the local stand-in), each device gets a session of its own, and each account
 * reaches its own host.
 *
 * - `GET /auth/start?redirect&challenge&device`: begins a sign-in (browser).
 * - `POST /auth/local`, `GET /auth/google/callback`: the provider's answer; sends the browser back with a code.
 * - `POST /auth/token {code, verifier}`: the client trades the code for `{token, account, session}`.
 * - `GET /api/me`, `POST /api/sign-out`, `GET /api/sessions`, `DELETE /api/sessions/:id`.
 */
export function accountGate(
  directory: AccountDirectory,
  hosts: AccountHosts,
  signIn: SignIn,
): Gate {
  const withSyncWriteSlot = createSemaphore(3);
  const withBlobWriteSlot = createSemaphore(6);

  const session = async (req: import('node:http').IncomingMessage) => {
    assertSameOriginMutation(req);
    const found = await directory.authenticate(requestToken(req));
    if (!found) throw new HttpError(401, 'Sign in first.');

    return found;
  };

  const failed = (err: unknown) => {
    if (err instanceof SignInError) throw new HttpError(400, err.message);
    throw err;
  };

  return {
    refusal: 'Sign in first.',
    async reach(token) {
      const found = await directory.authenticate(token);
      if (!found) return undefined;
      const {host, dispatcher, preview} = await hosts.get(found.accountId);

      return {dispatcher, events: host.events, preview};
    },
    capabilities: () => ({signIn: signIn.provider, storageRpc: true}),
    async routes(req, res, path) {
      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', 'http://host');

      try {
        if (method === 'GET' && path === '/auth/start') {
          const started = signIn.start({
            redirect: url.searchParams.get('redirect') ?? '/',
            challenge: url.searchParams.get('challenge') ?? '',
            device: url.searchParams.get('device') ?? 'Browser',
          });

          if ('page' in started) sendHtml(res, 200, started.page);
          else redirect(res, started.location);

          return true;
        }

        if (method === 'POST' && path === '/auth/local') {
          const form = await readForm(req);
          redirect(
            res,
            signIn.local(
              form.get('state') ?? '',
              form.get('email') ?? '',
              form.get('name') ?? '',
            ),
          );

          return true;
        }

        if (method === 'GET' && path === '/auth/google/callback') {
          const error = url.searchParams.get('error');
          if (error) throw new SignInError(`Google sign-in stopped: ${error}.`);
          redirect(
            res,
            await signIn.google(
              url.searchParams.get('state') ?? '',
              url.searchParams.get('code') ?? '',
            ),
          );

          return true;
        }

        if (method === 'POST' && path === '/auth/token') {
          const body = (await readJson(req)) as {
            code?: unknown;
            verifier?: unknown;
          };

          const {login, device} = signIn.redeem(
            String(body.code ?? ''),
            String(body.verifier ?? ''),
          );

          const account = await directory.signIn(login);
          const {session: made, token} = await directory.newSession(
            account.id,
            device,
          );

          res.setHeader('set-cookie', sessionCookieHeader(req, token));
          send(res, 200, {token, account, session: made});

          return true;
        }
      } catch (err) {
        failed(err);
      }

      if (method === 'GET' && path === API_ROUTES.me) {
        const token = requestToken(req);
        const found = await session(req);
        if (token) res.setHeader('set-cookie', sessionCookieHeader(req, token));
        send(res, 200, {
          account: await directory.account(found.accountId),
          session: found,
        });

        return true;
      }

      if (method === 'POST' && path === API_ROUTES.signOut) {
        const found = await session(req);
        await directory.endSession(found.accountId, found.id);
        res.setHeader('set-cookie', clearSessionCookieHeaders(req));
        send(res, 200, {ok: true});

        return true;
      }

      if (method === 'GET' && path === API_ROUTES.sessions) {
        const found = await session(req);
        send(res, 200, await directory.sessions(found.accountId));

        return true;
      }

      if (method === 'GET' && path === API_ROUTES.snapshot) {
        const found = await session(req);
        const snapshot = await hosts.exportSnapshot(found.accountId);
        send(res, 200, snapshot, req);

        return true;
      }

      if (method === 'POST' && path === API_ROUTES.snapshot) {
        const found = await session(req);
        // Snapshots can contain full thread histories; allow up to 50 MB.
        const body = (await readJson(req, 50 * 1024 * 1024)) as StorageSnapshot;

        if (
          !body ||
          body.version !== 1 ||
          typeof body.collections !== 'object' ||
          typeof body.documents !== 'object'
        ) {
          throw new HttpError(400, 'Invalid storage snapshot.');
        }

        const count = await withSyncWriteSlot(() =>
          hosts.importSnapshot(found.accountId, body),
        );

        send(res, 200, count, req);

        return true;
      }

      // --- Chunked, resumable sync protocol (/api/sync/*) ---

      if (method === 'GET' && path === API_ROUTES.syncManifest) {
        const found = await session(req);
        const manifest = await hosts.syncManifest(found.accountId);
        send(res, 200, manifest, req);

        return true;
      }

      if (method === 'GET' && path === API_ROUTES.syncMeta) {
        const found = await session(req);
        const rawHostId = req.headers['x-werk-host-id'];
        const clientHostId =
          typeof rawHostId === 'string' && rawHostId.trim()
            ? rawHostId.trim()
            : undefined;

        const meta = await hosts.exportSyncMeta(found.accountId, clientHostId);
        send(res, 200, meta, req);

        return true;
      }

      if (method === 'POST' && path === API_ROUTES.syncMeta) {
        const found = await session(req);
        const body = (await readJson(
          req,
          25 * 1024 * 1024,
          128 * 1024 * 1024,
        )) as SyncMeta & {
          mode?: 'merge' | 'replace';
          preferIncoming?: boolean;
        };

        if (
          !body ||
          body.version !== 1 ||
          typeof body.collections !== 'object' ||
          typeof body.documents !== 'object'
        ) {
          throw new HttpError(400, 'Invalid sync metadata.');
        }

        const mode = body.mode === 'replace' ? 'replace' : 'merge';
        const clientHostId =
          typeof (body as {hostId?: unknown}).hostId === 'string' &&
          (body as {hostId?: string}).hostId!.trim()
            ? (body as {hostId?: string}).hostId!.trim()
            : undefined;

        const origin =
          typeof req.headers['x-werk-origin'] === 'string'
            ? req.headers['x-werk-origin']
            : undefined;

        const result = await withSyncWriteSlot(() =>
          hosts.importSyncMeta(
            found.accountId,
            body,
            mode,
            clientHostId,
            origin,
            Boolean(body.preferIncoming),
          ),
        );

        send(res, 200, result, req);

        return true;
      }

      if (method === 'POST' && path === API_ROUTES.syncThreadsFetch) {
        const found = await session(req);
        const body = (await readJson(req, 1024 * 1024)) as {
          ids?: unknown;
          markIds?: unknown;
        };

        const asked = body?.ids ?? body?.markIds;

        if (!Array.isArray(asked) || asked.length > 500) {
          throw new HttpError(400, 'Expected ids array (max 500).');
        }

        const ids = asked.filter((id): id is string => typeof id === 'string');

        send(
          res,
          200,
          body.ids
            ? await hosts.exportSyncThreads(found.accountId, ids)
            : await hosts.syncThreadMarks(found.accountId, ids),
          req,
        );

        return true;
      }

      if (method === 'POST' && path === API_ROUTES.syncThreads) {
        const found = await session(req);
        const body = (await readJson(
          req,
          Math.max(SYNC_MAX_THREAD_BATCH_BYTES, 30 * 1024 * 1024),
          256 * 1024 * 1024,
        )) as SyncThreadBatch;

        if (
          !body ||
          body.version !== 1 ||
          typeof body.threads !== 'object' ||
          body.threads === null
        ) {
          throw new HttpError(400, 'Invalid thread batch.');
        }

        const baseEventCounts =
          body.baseEventCounts &&
          typeof body.baseEventCounts === 'object' &&
          !Array.isArray(body.baseEventCounts)
            ? Object.fromEntries(
                Object.entries(body.baseEventCounts).filter(
                  (entry): entry is [string, number] =>
                    typeof entry[1] === 'number' && Number.isFinite(entry[1]),
                ),
              )
            : undefined;

        const batch: SyncThreadBatch = {
          version: 1,
          mode: body.mode === 'replace' ? 'replace' : 'merge',
          ...(body.preferIncoming === true && {preferIncoming: true}),
          ...(baseEventCounts &&
            Object.keys(baseEventCounts).length > 0 && {baseEventCounts}),
          ...(body.baseTurns &&
            typeof body.baseTurns === 'object' && {baseTurns: body.baseTurns}),
          threads: body.threads,
        };

        const origin =
          typeof req.headers['x-werk-origin'] === 'string'
            ? req.headers['x-werk-origin']
            : undefined;

        const result = await withSyncWriteSlot(() =>
          hosts.importSyncThreads(found.accountId, batch, origin),
        );

        // An older app sends a busy thread again as soon as it has the answer, for as long as the turn is open.
        if (result.busyIds?.length && !body.knowsBusy)
          await sleep(BUSY_WAIT_MS);

        send(res, 200, result, req);

        return true;
      }

      if (path === API_ROUTES.syncBlob) {
        const found = await session(req);
        const key = url.searchParams.get('key') ?? '';

        if (!isSafeSyncBlobKey(key)) {
          throw new HttpError(400, 'Invalid blob key.');
        }

        if (method === 'GET') {
          const bytes = await hosts.readSyncBlob(found.accountId, key);

          if (!bytes) {
            throw new HttpError(404, 'Blob not found.');
          }

          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(bytes.byteLength),
            'cache-control': 'no-store',
            [API_VERSION_HEADER]: String(HOST_API_VERSION),
          });

          res.end(bytes);

          return true;
        }

        if (method === 'PUT') {
          const raw = await readRawBody(req, SYNC_MAX_BLOB_BYTES);
          await withBlobWriteSlot(() =>
            hosts.writeSyncBlob(found.accountId, key, raw),
          );

          send(res, 200, {ok: true, bytes: raw.byteLength}, req);

          return true;
        }
      }

      if (method === 'POST' && path === API_ROUTES.syncBlobsBatch) {
        const found = await session(req);
        const body = (await readJson(
          req,
          25 * 1024 * 1024,
          64 * 1024 * 1024,
        )) as SyncBlobBatch;

        if (
          !body ||
          body.version !== 1 ||
          typeof body.blobs !== 'object' ||
          body.blobs === null ||
          Array.isArray(body.blobs)
        ) {
          throw new HttpError(400, 'Invalid blob batch.');
        }

        const entries: {key: string; bytes: Uint8Array}[] = [];
        let totalBytes = 0;

        for (const [key, b64] of Object.entries(body.blobs)) {
          if (!isSafeSyncBlobKey(key) || typeof b64 !== 'string') {
            throw new HttpError(400, `Invalid blob entry "${key}".`);
          }

          const bytes = Buffer.from(b64, 'base64');

          if (bytes.byteLength > SYNC_MAX_BLOB_BYTES) {
            throw new HttpError(413, `Blob "${key}" exceeds limit.`);
          }

          totalBytes += bytes.byteLength;

          if (totalBytes > SYNC_MAX_BLOB_BATCH_BYTES) {
            throw new HttpError(413, 'Blob batch exceeds limit.');
          }

          entries.push({key, bytes});
        }

        const result = await withBlobWriteSlot(() =>
          hosts.writeSyncBlobBatch(found.accountId, entries),
        );

        send(res, 200, result, req);

        return true;
      }

      if (method === 'GET' && path === SYNC_EVENTS_PATH) {
        const found = await session(req);
        if (res.destroyed || res.writableEnded) return true;
        const token = requestToken(req);
        const clientOrigin =
          typeof req.headers['x-loop-origin'] === 'string'
            ? req.headers['x-loop-origin']
            : undefined;

        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
          [API_VERSION_HEADER]: String(HOST_API_VERSION),
        });

        res.write(': connected\n\n');

        const unsubscribe = hosts.subscribeChanges(found.accountId, event => {
          if (res.writableEnded || res.destroyed) return;

          if (clientOrigin && event.origin && event.origin === clientOrigin) {
            return;
          }

          res.write(`data: ${JSON.stringify(event)}\n\n`);
        });

        const beat = setInterval(() => {
          if (res.writableEnded || res.destroyed) return;
          void directory
            .authenticate(token)
            .then(still => {
              if (res.writableEnded || res.destroyed) return;
              if (!still) return res.end();
              res.write(': ping\n\n');
            })
            .catch(() => {
              if (!res.writableEnded && !res.destroyed) res.end();
            });
        }, 25_000);

        beat.unref?.();

        let closed = false;

        const cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(beat);
          unsubscribe();
        };

        req.on('close', cleanup);
        res.on('close', cleanup);

        return true;
      }

      if (method === 'POST' && path === STORAGE_RPC_PATH) {
        const found = await session(req);
        const origin =
          typeof req.headers['x-loop-origin'] === 'string'
            ? req.headers['x-loop-origin']
            : undefined;

        const body = (await readJson(
          req,
          25 * 1024 * 1024,
          128 * 1024 * 1024,
        )) as {
          op?: unknown;
          args?: unknown;
        };

        if (typeof body?.op !== 'string' || !Array.isArray(body.args)) {
          throw new HttpError(400, 'Expected {op, args}.');
        }

        try {
          const decodedArgs = decodeWire(body.args) as unknown[];

          if (body.op === 'threadLog.readEventTail') {
            const rawJson = await hosts.storageRpcRaw(
              found.accountId,
              body.op,
              decodedArgs,
            );

            if (rawJson !== null) {
              sendRawJson(res, 200, `{"ok":true,"value":${rawJson}}`, req);

              return true;
            }
          }

          const value = await hosts.storageRpc(
            found.accountId,
            body.op,
            decodedArgs,
            origin,
          );

          const wireValue = JSON_ONLY_STORAGE_RPC_OPS.has(body.op)
            ? (value ?? null)
            : encodeWire(value ?? null);

          send(res, 200, {ok: true, value: wireValue}, req);
        } catch (err) {
          send(res, 200, serializeStorageRpcError(err), req);
        }

        return true;
      }

      if (method === 'POST' && path === CLOUD_PROVIDER_RPC_PATH) {
        const found = await session(req);
        const body = (await readJson(
          req,
          10 * 1024 * 1024,
          32 * 1024 * 1024,
        )) as {
          op?: unknown;
          args?: unknown;
        };

        if (typeof body?.op !== 'string' || !Array.isArray(body.args)) {
          throw new HttpError(400, 'Expected {op, args}.');
        }

        try {
          const value = await hosts.cloudProviderRpc(
            found.accountId,
            body.op,
            body.args,
          );

          send(res, 200, {ok: true, value: value ?? null}, req);
        } catch (err) {
          send(res, 200, serializeCloudProviderError(err), req);
        }

        return true;
      }

      if (method === 'POST' && path === CLOUD_PROVIDER_EXEC_STREAM_PATH) {
        const found = await session(req);
        if (res.destroyed || res.writableEnded) return true;
        const token = requestToken(req);
        const body = (await readJson(req, 2 * 1024 * 1024)) as {
          id?: unknown;
          command?: unknown;
          opts?: Pick<
            BoxExecOptions,
            'cwd' | 'env' | 'timeoutMs' | 'shell' | 'maxOutputBytes'
          >;
        };

        if (res.destroyed || res.writableEnded) return true;

        if (typeof body?.id !== 'string' || typeof body?.command !== 'string') {
          throw new HttpError(400, 'Expected {id, command, opts?}.');
        }

        res.writeHead(200, {
          'content-type': 'application/x-ndjson',
          'cache-control': 'no-cache, no-transform',
          'x-accel-buffering': 'no',
        });

        const ac = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) ac.abort();
        });

        const writeFrame = (frame: unknown) => {
          if (!res.writableEnded) res.write(`${JSON.stringify(frame)}\n`);
        };

        const beat = setInterval(() => {
          if (res.writableEnded || res.destroyed) return;
          void directory
            .authenticate(token)
            .then(still => {
              if (res.writableEnded || res.destroyed) return;

              if (!still) {
                ac.abort();
                res.end();

                return;
              }

              writeFrame({type: 'ping'});
            })
            .catch(() => {});
        }, 20_000);

        beat.unref?.();

        try {
          const value = await hosts.cloudProviderExecStream(
            found.accountId,
            body.id,
            body.command,
            {
              ...body.opts,
              signal: ac.signal,
              onChunk: data => writeFrame({type: 'chunk', data}),
            },
          );

          writeFrame({type: 'result', value});
        } catch (err) {
          if (!ac.signal.aborted) {
            writeFrame({type: 'error', ...serializeCloudProviderError(err)});
          }
        } finally {
          clearInterval(beat);
          if (!res.writableEnded) res.end();
        }

        return true;
      }

      if (method === 'POST' && path === CLOUD_PROVIDER_PTY_OPEN_PATH) {
        const found = await session(req);
        if (res.destroyed || res.writableEnded) return true;
        const token = requestToken(req);
        const body = (await readJson(req, 256 * 1024)) as {
          id?: unknown;
          cwd?: unknown;
          cols?: unknown;
          rows?: unknown;
          env?: Record<string, string>;
        };

        if (res.destroyed || res.writableEnded) return true;

        if (
          typeof body?.id !== 'string' ||
          typeof body?.cwd !== 'string' ||
          typeof body?.cols !== 'number' ||
          typeof body?.rows !== 'number'
        ) {
          throw new HttpError(400, 'Expected {id, cwd, cols, rows, env?}.');
        }

        res.writeHead(200, {
          'content-type': 'application/x-ndjson',
          'cache-control': 'no-cache, no-transform',
          'x-accel-buffering': 'no',
        });

        const writeFrame = (frame: unknown) => {
          if (!res.writableEnded) res.write(`${JSON.stringify(frame)}\n`);
        };

        let ptyId: string | undefined;
        let closed = false;

        const beat = setInterval(() => {
          if (res.writableEnded || res.destroyed) return;
          void directory
            .authenticate(token)
            .then(still => {
              if (res.writableEnded || res.destroyed) return;

              if (!still) {
                if (ptyId) hosts.killCloudPty(found.accountId, ptyId);
                res.end();

                return;
              }

              writeFrame({type: 'ping'});
            })
            .catch(() => {});
        }, 20_000);

        beat.unref?.();

        const cleanup = () => {
          closed = true;
          clearInterval(beat);
          if (ptyId) hosts.killCloudPty(found.accountId, ptyId);
        };

        res.on('close', cleanup);

        try {
          const opened = await hosts.openCloudPty(found.accountId, body.id, {
            cwd: body.cwd,
            cols: body.cols,
            rows: body.rows,
            ...(body.env && {env: body.env}),
            onData: data => writeFrame({type: 'data', data}),
            onExit: exitCode => {
              clearInterval(beat);
              writeFrame({type: 'exit', exitCode});
              if (!res.writableEnded) res.end();
            },
          });

          ptyId = opened.ptyId;

          if (closed) {
            hosts.killCloudPty(found.accountId, ptyId);
            if (!res.writableEnded) res.end();
          } else {
            writeFrame({type: 'opened', ptyId});
          }
        } catch (err) {
          clearInterval(beat);
          writeFrame({type: 'error', ...serializeCloudProviderError(err)});
          if (!res.writableEnded) res.end();
        }

        return true;
      }

      if (method === 'POST' && path === CLOUD_PROVIDER_PTY_WRITE_PATH) {
        const found = await session(req);
        const body = (await readJson(req, 1024 * 1024)) as {
          ptyId?: unknown;
          data?: unknown;
        };

        if (typeof body?.ptyId !== 'string' || typeof body?.data !== 'string') {
          throw new HttpError(400, 'Expected {ptyId, data}.');
        }

        const ok = hosts.writeCloudPty(found.accountId, body.ptyId, body.data);
        if (!ok) throw new HttpError(404, 'Terminal session not found.');
        send(res, 200, {ok: true});

        return true;
      }

      if (method === 'POST' && path === CLOUD_PROVIDER_PTY_RESIZE_PATH) {
        const found = await session(req);
        const body = (await readJson(req, 64 * 1024)) as {
          ptyId?: unknown;
          cols?: unknown;
          rows?: unknown;
        };

        if (
          typeof body?.ptyId !== 'string' ||
          typeof body?.cols !== 'number' ||
          typeof body?.rows !== 'number'
        ) {
          throw new HttpError(400, 'Expected {ptyId, cols, rows}.');
        }

        const ok = hosts.resizeCloudPty(
          found.accountId,
          body.ptyId,
          body.cols,
          body.rows,
        );

        if (!ok) throw new HttpError(404, 'Terminal session not found.');
        send(res, 200, {ok: true});

        return true;
      }

      if (method === 'POST' && path === CLOUD_PROVIDER_PTY_KILL_PATH) {
        const found = await session(req);
        const body = (await readJson(req, 64 * 1024)) as {ptyId?: unknown};

        if (typeof body?.ptyId !== 'string') {
          throw new HttpError(400, 'Expected {ptyId}.');
        }

        hosts.killCloudPty(found.accountId, body.ptyId);
        send(res, 200, {ok: true});

        return true;
      }

      const end = /^\/api\/sessions\/([0-9a-f]+)$/.exec(path);

      if (method === 'DELETE' && end) {
        const found = await session(req);
        if (!(await directory.endSession(found.accountId, end[1]!)))
          throw new HttpError(404, 'No such session.');
        send(res, 200, {ok: true});

        return true;
      }

      return false;
    },
  };
}
