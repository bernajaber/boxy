import {HttpHostTransport} from '@n8n-werk/protocol/host-api/http-transport';
import {RpcPeer} from '@n8n-werk/protocol/host-api/port-rpc';
import type {WebContents} from 'electron';
import {MessageChannelMain} from 'electron';

import {HOST_PORT_CHANNEL} from '../shared/main-calls';

/**
 * Connects Electron desktop to a remote n8n Werk cloud server (`/api/call` + `/api/events` SSE) when the user is
 * signed in to an account.
 *
 * Supports both `MessagePort` (utility-server mode) and direct push forwarding (in-process mode), delegating HTTP/SSE
 * framing, 401/426 handling, stall detection, and reconnect backoff to the shared `HttpHostTransport`.
 */
export class RemoteAccountBridge {
  private readonly peers = new Set<{
    peer: RpcPeer;
    close: () => void;
  }>();

  private readonly transport: HttpHostTransport;
  private stopped = false;

  constructor(
    readonly serverUrl: string,
    readonly token: string,
    onUnauthorized: () => void,
    private readonly onPush?: (name: string, payload: unknown) => void,
    log: (line: string) => void = line =>
      console.error(`[account-bridge] ${line}`),
  ) {
    this.transport = new HttpHostTransport({
      base: serverUrl,
      token,
      onUnauthorized,
      onOutdated: message => log(`Client version rejected (426): ${message}`),
      onDisconnect: err =>
        log(
          `SSE disconnected: ${err instanceof Error ? err.message : String(err)}`,
        ),
      onReconnect: () => {
        void this.callRemote('getSettings', [])
          .then(s => this.broadcast('settingsChanged', s))
          .catch(() => {});

        this.broadcast('catalogChanged', undefined);
        this.broadcast('mcpChanged', undefined);
        this.broadcast('botsChanged', undefined);
      },
    });

    this.transport.startEvents((name, payload) =>
      this.broadcast(name, payload),
    );
  }

  /** Gives a window its own `MessagePort` to the remote account server. */
  connect(contents: WebContents): void {
    if (this.stopped || contents.isDestroyed()) return;
    const {port1, port2} = new MessageChannelMain();

    const peer = new RpcPeer(
      {post: message => port1.postMessage(message)},
      (name, args) => this.callRemote(name, args),
    );

    const entry = {
      peer,
      close: () => {
        peer.close();
        port1.close();
      },
    };

    port1.on('message', e => peer.receive(e.data));
    port1.on('close', () => {
      peer.close();
      this.peers.delete(entry);
    });

    port1.start();
    this.peers.add(entry);
    contents.postMessage(HOST_PORT_CHANNEL, null, [port2]);
  }

  /** Calls a host method on the remote account server. */
  callRemote(name: string, args: unknown[]): Promise<unknown> {
    return this.transport.call(name, args);
  }

  stop(): void {
    this.stopped = true;
    this.transport.stop();
    for (const entry of this.peers) entry.close();
    this.peers.clear();
  }

  private broadcast(name: string, payload: unknown): void {
    this.onPush?.(name, payload);

    for (const {peer} of this.peers) {
      try {
        peer.push(name, payload);
      } catch {
        // Peer closed.
      }
    }
  }
}
