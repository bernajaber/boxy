import {pushCapability} from '@n8n-werk/protocol/host-api/capabilities';
import type {
  InvokeName,
  InvokeResult,
  Pushes,
} from '@n8n-werk/protocol/host-api/ipc';
import {decodeWire, encodeWire} from '@n8n-werk/protocol/host-api/wire';

import type {DispatchOptions, Dispatcher} from '../dispatcher.ts';
import type {HostEvents, PushName} from '../events.ts';

export interface HostClient {
  invoke<K extends InvokeName>(
    name: K,
    ...args: unknown[]
  ): Promise<InvokeResult<K>>;
  on<K extends PushName>(
    name: K,
    listener: (payload: Pushes[K]) => void,
  ): () => void;
  close(): void;
  /** Resolves once the connection is gone, whichever side ended it; never for a host in this process. */
  closed: Promise<void>;
}

export interface InMemoryOptions extends DispatchOptions {
  /**
   * Copy as JSON does, the way HTTP and server-sent events carry it, instead of by structured clone the way Electron
   * IPC and a `MessagePort` do.
   */
  json?: boolean;
}

/** A copy of a value as it arrives after crossing JSON, with the wire encoding a JSON transport applies. */
const jsonCopy = (value: unknown): unknown =>
  decodeWire(JSON.parse(JSON.stringify(encodeWire(value) ?? null)));

/**
 * A client connected in the same process, with everything copied as if it had crossed a wire: what a WebSocket client
 * will see, without the socket. Used in tests to prove the host doesn't depend on Electron IPC.
 */
export function connectInMemory(
  dispatcher: Dispatcher,
  events: HostEvents,
  {json = false, ...options}: InMemoryOptions = {},
): HostClient {
  const copy = json ? jsonCopy : structuredClone;
  const listeners = new Map<PushName, Set<(payload: unknown) => void>>();
  const unsubscribe = events.subscribe((name, payload) => {
    if (options.remote && pushCapability(name) === 'local-only') return;
    const set = listeners.get(name);
    if (!set?.size) return;
    const copied = copy(payload);
    for (const listener of set) listener(copied);
  });

  return {
    async invoke(name, ...args) {
      const result = await dispatcher.call(
        name,
        copy(args) as unknown[],
        options,
      );

      return (result === undefined ? undefined : copy(result)) as never;
    },
    on(name, listener) {
      const set = listeners.get(name) ?? new Set();
      set.add(listener as (payload: unknown) => void);
      listeners.set(name, set);

      return () => set.delete(listener as (payload: unknown) => void);
    },
    close: unsubscribe,
    closed: new Promise(() => {}),
  };
}
