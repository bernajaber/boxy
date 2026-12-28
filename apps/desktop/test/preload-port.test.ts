import assert from 'node:assert/strict';
import {mock, test} from 'node:test';
import {MessageChannel, type MessagePort} from 'node:worker_threads';

import {HOST_PORT_CHANNEL, SERVER_ARG} from '../src/shared/main-calls';

type Handler = (event: {ports: MessagePort[]}, payload: unknown) => void;

const handlers = new Map<string, Handler>();
let api: Record<string, (...args: unknown[]) => Promise<unknown>> = {};

mock.module('electron', {
  exports: {
    contextBridge: {
      exposeInMainWorld: (_name: string, value: typeof api) => (api = value),
    },
    ipcRenderer: {
      on: (channel: string, handler: Handler) => handlers.set(channel, handler),
      send: () => {},
      invoke: async () => undefined,
      removeListener: () => {},
    },
    webUtils: {getPathForFile: () => ''},
  },
});

test(
  'calls to a server that died fail instead of waiting forever',
  {timeout: 10_000},
  async () => {
    process.argv.push(SERVER_ARG);
    await import('../src/preload/index');
    const {port1, port2} = new MessageChannel();
    handlers.get(HOST_PORT_CHANNEL)!({ports: [port2]}, null);

    const waiting = api.getSettings!();
    // The server's process ending closes its end of the port.
    port1.close();
    await assert.rejects(waiting, /server stopped before answering/);
    await assert.rejects(api.getSettings!(), /server stopped before answering/);
  },
);
