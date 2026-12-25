import {createConnection, createServer, type Socket} from 'node:net';

import {RpcPeer, type RpcPort} from '@n8n-werk/protocol/host-api/port-rpc';
import {
  decodeWire,
  encodeWire,
  HOST_API_VERSION,
  MIN_CLIENT_API_VERSION,
} from '@n8n-werk/protocol/host-api/wire';

import type {Host} from './create-host.ts';
import type {HostClient} from './memory/memory-transport.ts';
import {osPlatform} from './platform.ts';
import {servePort} from './port-server.ts';

/**
 * The socket a data folder's host answers on, so a `loop` started while the app (or another `loop`) holds the folder
 * uses that host instead of opening a second one. The same calls and pushes as a window's port (`servePort`).
 */
const hostSocketPath = (dataDir: string): string =>
  osPlatform.ipc.endpoint(dataDir);

/** The first message on a connection: the host's contract version and the oldest client it serves. */
const HELLO = 'hostHello';

interface Hello {
  version: number;
  minClient: number;
}

/**
 * One message per line, as JSON with bytes in base64 (`encodeWire`): the app's Electron and `loop`'s Node needn't share
 * a V8 serialization format.
 */
function lineWire(socket: Socket, onMessage: (data: unknown) => void): RpcPort {
  let buffered = '';
  socket.setEncoding('utf8');

  socket.on('data', (chunk: string) => {
    buffered += chunk;

    for (
      let end = buffered.indexOf('\n');
      end >= 0;
      end = buffered.indexOf('\n')
    ) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);

      try {
        if (line) onMessage(decodeWire(JSON.parse(line)));
      } catch {
        socket.destroy();

        return;
      }
    }
  });

  return {
    post: message => {
      if (socket.writable)
        socket.write(`${JSON.stringify(encodeWire(message))}\n`);
    },
  };
}

/** Calls that name, as their first argument, a thread the caller works in or reads. */
const THREAD_CALLS = new Set([
  'messageThread',
  'sendToThread',
  'threadEventsSince',
  'queuedMessage',
]);

/**
 * The thread a call works in, which its connection then follows: a `loop` streams its own threads' replies whatever
 * thread the app has open (the host's one open thread is the window's).
 */
function threadOf(name: string, args: readonly unknown[]): string | undefined {
  const first = args[0];
  if (name === 'startThread')
    return (first as {id?: unknown} | undefined)?.id as string | undefined;

  return THREAD_CALLS.has(name) && typeof first === 'string'
    ? first
    : undefined;
}

export interface HostSocket {
  close(): Promise<void>;
}

/**
 * Serves `host` on `<dataDir>/host.sock`, readable only by the user. Call it holding the folder's lock: a socket
 * already there was left by a host that died, and is replaced.
 */
export async function serveHostSocket(
  dataDir: string,
  host: Pick<Host, 'dispatcher' | 'events' | 'context'>,
): Promise<HostSocket> {
  const path = hostSocketPath(dataDir);
  const dispatcher = host.dispatcher(() => ({}) as never);
  const sockets = new Set<Socket>();
  osPlatform.ipc.prepare(path);

  const server = createServer(socket => {
    sockets.add(socket);
    const wire = lineWire(socket, data => client.receive(data));
    const hello: Hello = {
      version: HOST_API_VERSION,
      minClient: MIN_CLIENT_API_VERSION,
    };

    wire.post({t: 'push', name: HELLO, payload: hello});
    const followed = new Set<string>();
    const client = servePort(
      wire,
      {
        async call(name, args) {
          const asked = threadOf(name, args);
          if (asked) followed.add(asked);
          const result = await dispatcher.call(name, args);
          if (name === 'startThread' && typeof result === 'string')
            followed.add(result);

          return result;
        },
      },
      host.events,
      () => host.context.store.activeThreadId,
      threadId => followed.has(threadId),
    );

    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      client.close();
      sockets.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });

  osPlatform.ipc.secure(path);

  return {
    close: () =>
      new Promise(resolve => {
        for (const socket of sockets) socket.destroy();
        server.close(() => {
          osPlatform.ipc.cleanup(path);
          resolve();
        });
      }),
  };
}

/** Why this client can't use a host speaking `hello`, naming the side to update; null when it can. */
function mismatch({version, minClient}: Hello): string | null {
  if (HOST_API_VERSION < minClient)
    return `The host on this data folder needs host API ${minClient} or newer; this CLI uses ${HOST_API_VERSION}. Update werk.`;
  if (version < HOST_API_VERSION)
    return `The host on this data folder speaks host API ${version}; this CLI needs ${HOST_API_VERSION}. Update the app or CLI using this folder.`;

  return null;
}

/**
 * Connects to the host serving `<dataDir>/host.sock`. Session events, which come batched as one `event` push, are
 * handed to `event` listeners one by one, as the window's preload does. Fails with the socket's error (`ENOENT`,
 * `ECONNREFUSED`) when nothing serves it, and says which side to update when the versions don't match.
 */
export async function connectHostSocket(
  dataDir: string,
  timeoutMs = 5000,
): Promise<HostClient> {
  const socket = createConnection(hostSocketPath(dataDir));
  const listeners = new Map<string, Set<(payload: unknown) => void>>();

  const emit = (name: string, payload: unknown) => {
    for (const listener of listeners.get(name) ?? []) listener(payload);
  };

  let greet: (hello: Hello) => void = () => {};

  const greeted = new Promise<Hello>(resolve => (greet = resolve));
  const peer = new RpcPeer(
    lineWire(socket, data => peer.receive(data)),
    undefined,
    (name, payload) => {
      if (name === HELLO) greet(payload as Hello);
      else if (name === 'event')
        for (const event of payload as unknown[]) emit(name, event);
      else emit(name, payload);
    },
  );

  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });

    const hello = await Promise.race([
      greeted,
      new Promise<never>((_, reject) =>
        setTimeout(
          () =>
            reject(new Error('The host on this data folder did not answer.')),
          timeoutMs,
        ).unref(),
      ),
    ]);

    const refused = mismatch(hello);
    if (refused) throw new Error(refused);
  } catch (err) {
    socket.destroy();
    throw err;
  }

  socket.on('error', () => {});
  const closed = new Promise<void>(resolve => {
    socket.on('close', () => {
      peer.close();
      resolve();
    });
  });

  return {
    invoke: (name, ...args) => peer.call(name, args) as never,
    on(name, listener) {
      const set = listeners.get(name) ?? new Set();
      set.add(listener as (payload: unknown) => void);
      listeners.set(name, set);

      return () => set.delete(listener as (payload: unknown) => void);
    },
    close: () => socket.destroy(),
    closed,
  };
}
