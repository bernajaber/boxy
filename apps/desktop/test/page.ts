/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
/**
 * A browser page for tests that use the app's own components as a person does: happy-dom for the document, and
 * `window.n8nWerk` answered by the test.
 */
import {mkdtempSync, realpathSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, mock} from 'node:test';
import {pathToFileURL} from 'node:url';

import type {PushName} from '@n8n-werk/host';
import {pushChannels} from '@n8n-werk/protocol/host-api/ipc-channels';
import {Window} from 'happy-dom';
import {act, type ReactNode} from 'react';

const RENDERER = join(import.meta.dirname, '..', 'src', 'renderer', 'src');

const page = new Window({url: 'http://localhost/'});

for (const key of Object.getOwnPropertyNames(page))
  if (!(key in globalThis))
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: page[key as keyof Window],
    });

Object.assign(globalThis, {
  window: page,
  // The page's window doesn't take Node's own.
  Event: page.Event,
  CustomEvent: page.CustomEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const rendererUrl = (path: string) => pathToFileURL(join(RENDERER, path)).href;

// These read what only Vite defines (`import.meta.env`, `import.meta.glob`) as they load.
mock.module(rendererUrl('lib/telemetry.ts'), {
  exports: {
    telemetry: new Proxy({}, {get: () => () => undefined}),
    TelemetrySync: () => null,
  },
});

mock.module(rendererUrl('features/settings/provider-avatar.tsx'), {
  exports: {ProviderAvatar: () => null},
});

mock.module(rendererUrl('features/onboarding/import-step.tsx'), {
  exports: {ImportPicker: () => null, ImportStep: () => null},
});

mock.module(rendererUrl('lib/branding.ts'), {
  exports: {setBranding: () => {}, useBranding: () => 'default'},
});

mock.module(rendererUrl('app/titlebar.tsx'), {
  exports: {Titlebar: () => null},
});

// Stylesheets are the build's to read.
createRequire(import.meta.url).extensions['.css'] = () => {};

/** A renderer module by its path under `src`, since the tests are type-checked without JSX. */
export const load = <T>(path: string) =>
  import(rendererUrl(path)) as Promise<T>;

/** What the preload gives the page. Calls the test doesn't answer resolve to null; `on…` ones subscribe to nothing. */
export function answerHost(calls: Record<string, unknown>): void {
  const api = new Proxy(calls, {
    get: (_, name: string) =>
      name in calls
        ? calls[name]
        : name.startsWith('on')
          ? () => () => {}
          : async () => null,
    has: () => true,
  });

  Object.assign(window, {n8nWerk: api});
}

/** Runs `action`, then lets what it started (answers of the host, renders) finish. */
export async function settle(action: () => unknown = () => {}): Promise<void> {
  await act(async () => {
    await action();
    await new Promise(resolve => setImmediate(resolve));
  });
}

/** Waits for what the host answers in its own time to reach the page. */
export async function until(
  done: () => boolean | Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + 30_000;

  while (!(await done())) {
    if (Date.now() > deadline)
      throw new Error(`Still waiting. The page: ${document.body.textContent}`);
    await settle();
  }
}

export async function render(node: ReactNode) {
  // Loaded here, as it looks for a document when it loads.
  const {createRoot} = await import('react-dom/client');
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  await settle(() => root.render(node));

  return {
    text: () => container.textContent ?? '',
    find: <E extends HTMLElement>(selector: string) =>
      container.querySelector<E>(selector),
    button: (label: string) => {
      const found = [...container.querySelectorAll('button')].filter(
        b => (b.getAttribute('aria-label') ?? b.textContent) === label,
      );

      if (found.length !== 1)
        throw new Error(`${found.length} buttons named "${label}"`);

      return found[0]!;
    },
    rerender: (next: ReactNode) => settle(() => root.render(next)),
    unmount: async () => {
      await settle(() => root.unmount());
      container.remove();
    },
  };
}

/** Types over a field's text, through the setter React watches. */
export function type(
  field: HTMLInputElement | HTMLTextAreaElement,
  text: string,
): Promise<void> {
  return settle(() => {
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(field),
      'value',
    )!.set!.call(field, text);

    field.dispatchEvent(new window.Event('input', {bubbles: true}));
  });
}

/** A real host on an empty data folder of its own, answering the page's calls as the preload's do. */
export async function openHost() {
  const {connectInMemory, createHost, passthroughImages} =
    await import('@n8n-werk/host');

  const {plainCipher} = await import('@n8n-werk/host/desktop');
  const {localSandboxes} = await import('@n8n-werk/sandbox');
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'boxy-page-')));
  const host = await createHost({
    env: {
      dataDir,
      homeDir: dataDir,
      cipher: plainCipher,
      images: passthroughImages,
      sandboxes: localSandboxes('none'),
      // No checks of a new key over the network.
      ephemeral: true,
    },
    loadCatalog: false,
  });

  after(() => host.dispose());
  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
  );

  const call = (name: string, ...args: unknown[]): Promise<unknown> =>
    client.invoke(name as never, ...args);

  // The preload's name for what the host pushes: `onEvent` for `event`.
  const push = (name: string) =>
    (name === 'onWorkspaceUpdate'
      ? 'workspaceChanged'
      : name.slice(2, 3).toLowerCase() + name.slice(3)) as PushName;

  Object.assign(window, {
    n8nWerk: new Proxy(
      {capabilities: {local: true}},
      {
        get: (api, name: string) => {
          if (name in api) return api[name as 'capabilities'];
          if (!name.startsWith('on'))
            return (...args: unknown[]) => call(name, ...args);

          if (push(name) in pushChannels)
            return (listener: () => void) => client.on(push(name), listener);

          return undefined;
        },
      },
    ),
  });

  return {dataDir, call, context: host.context};
}
