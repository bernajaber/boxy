import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mock, type TestContext} from 'node:test';
import {setImmediate as tick} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

import {connectInMemory, createHost, passthroughImages} from '@n8n-werk/host';
import {LocalSandbox, localSandboxes} from '@n8n-werk/sandbox';

/**
 * The renderer's real hooks and components, run by React, over a real host with a real git checkout and a fake model.
 * There is no DOM: a probe calls the component, and the tests read the elements it returns and call their handlers.
 */
const RENDERER = join(import.meta.dirname, '../src/renderer/src');
export const renderer = (path: string) =>
  pathToFileURL(join(RENDERER, path)).href;

for (const css of [
  'features/sidebar/project-tree.css',
  'features/artifacts/code-guide.css',
  'features/artifacts/doc-editor/doc-editor.css',
  'features/changes/file-editor.css',
  'features/changes/diff-viewer.css',
  'features/changes/monaco.css',
])
  mock.module(renderer(css), {exports: {}});

// These read what only Vite provides.
mock.module(renderer('features/settings/provider-avatar.tsx'), {
  exports: {ProviderAvatar: () => null},
});

mock.module(renderer('features/onboarding/import-step.tsx'), {
  exports: {ImportPicker: () => null, ImportStep: () => null},
});

// The code editor needs a browser.
mock.module(renderer('features/changes/monaco.ts'), {
  exports: {monaco: {}, languageFor: () => 'plaintext'},
});

mock.module(renderer('lib/telemetry.ts'), {
  exports: {telemetry: {track() {}}, TelemetrySync: () => null},
});

Object.assign(globalThis, {
  window: Object.assign(new EventTarget(), {
    n8nWerk: {},
    HTMLIFrameElement: class {},
  }),
  document: Object.assign(new EventTarget(), {hidden: false}),
  IS_REACT_ACT_ENVIRONMENT: true,
});

const require = createRequire(import.meta.url);
const React = require('react');
const {createRoot} = require('react-dom/client');

export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

export const commit = (cwd: string, file: string, text: string) => {
  writeFileSync(join(cwd, file), text);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', file);
};

function gate<T = void>() {
  let open!: (value: T) => void;
  const opened = new Promise<T>(resolve => (open = resolve));

  return {opened, open};
}

export interface El {
  type: any;
  key: string | null;
  props: Record<string, any>;
}

const isEl = (v: unknown): v is El =>
  typeof v === 'object' && v !== null && '$$typeof' in v && 'props' in v;

/** Every element in what a component returned, the ones handed over in props included. */
export function elements(node: unknown): El[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isEl(node)) return [];

  return [node, ...Object.values(node.props).flatMap(elements)];
}

/** A model whose replies last until `finish`; `asked` is the first prompt it gets. */
function fakeModel() {
  const {opened: asked, open: ask} = gate<string>();
  const {opened: finished, open: finish} = gate();

  return {
    asked,
    finish,
    specificationVersion: 'v4',
    provider: 'fake',
    modelId: 'fake',
    supportedUrls: {},
    async doStream({prompt}: {prompt: unknown}) {
      ask(JSON.stringify(prompt));

      return {
        stream: new ReadableStream({
          async start(c) {
            await finished;
            c.enqueue({
              type: 'finish',
              usage: {inputTokens: {total: 1}, outputTokens: {total: 1}},
              finishReason: {unified: 'stop', raw: 'stop'},
            });

            c.close();
          },
        }),
      };
    },
  };
}

/** A project on a git checkout that tracks a bare origin, in a host the renderer talks to. */
export async function gitPlace(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'git-place-')));
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'app');
  mkdirSync(work);
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'config', 'user.email', 't@example.com');
  git(work, 'config', 'user.name', 't');
  commit(work, 'a.txt', 'one\n');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', '-q', '-u', 'origin', 'main');

  const host = await createHost({
    env: {
      dataDir: join(dir, 'data'),
      homeDir: join(dir, 'data'),
      cipher: {encrypt: value => value, decrypt: value => value},
      images: passthroughImages,
      sandboxes: localSandboxes('none'),
    },
    loadCatalog: false,
  });

  const {context: ctx, handlers: h} = host;
  const model = fakeModel();
  ctx.runtime = (() => ({
    model,
    sandbox: new LocalSandbox({root: work, isolation: 'none'}),
    inputs: {image: true, pdf: false},
    label: 'fake',
  })) as never;

  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
  );

  await h.createProject({name: 'App', sources: [{kind: 'folder', path: work}]});
  const projectId = ctx.store.activeProjectId!;

  /** The renderer's host calls that still run. */
  let running = 0;
  const held = new Map<string, Promise<void>>();

  /** Waits while a call is held, which doesn't count as running. */
  const pause = async (when: string) => {
    const opened = held.get(when);
    if (!opened) return;
    held.delete(when);
    running--;
    await opened;
    running++;
  };

  const bridge: any = new Proxy(
    {},
    {
      get(_, key: string) {
        // The delta stream is optional for a host.
        if (key === 'onWorkspaceUpdate' || key === 'getWorkspaceChanges')
          return undefined;

        if (/^on[A-Z]/.test(key))
          return (listener: (payload: unknown) => void) =>
            client.on(
              (key[2]!.toLowerCase() + key.slice(3)) as never,
              listener,
            );

        return async (...args: unknown[]) => {
          running++;

          try {
            await pause(`call ${key}`);
            const answer = await client.invoke(key as never, ...(args as []));
            await pause(`answer ${key}`);

            return answer;
          } finally {
            running--;
          }
        };
      },
    },
  );

  (globalThis as any).window.n8nWerk = bridge;

  const act = async (fn: () => unknown = () => {}) => {
    await React.act(async () => void fn());
    // Effects start their calls once that act is over.
    do await React.act(async () => tick());
    while (running > 0);
  };

  /** Lets the timers and calls under way go on until `ready` gives something. */
  const until = async <T>(ready: () => T) => {
    const deadline = Date.now() + 10_000;

    for (;;) {
      const found = ready();
      if (found) return found;
      assert.ok(Date.now() < deadline, `Timed out: ${ready}`);
      await act();
    }
  };

  t.after(async () => {
    model.finish();
    await host.dispose(1000);
    rmSync(dir, {recursive: true, force: true});
  });

  return {
    dir,
    work,
    origin,
    h,
    ctx,
    projectId,
    model,
    /** The host as the renderer sees it. */
    host: bridge,
    act,
    until,
    project: async () =>
      (await h.getWorkspace()).projects.find(p => p.id === projectId)!,
    async worktree(branch: string) {
      const id = (await h.createWorktree(projectId, {branch})).worktreeId!;

      return {
        id,
        path: ctx.store.project(projectId)!.worktrees!.find(w => w.id === id)!
          .repos[0]!.path,
        thread: ctx.store.createThread(projectId, branch, undefined, id).id,
      };
    },
    /** Keeps the next such call from the host, or its answer from the renderer, until the returned function is called. */
    hold(name: string, what: 'call' | 'answer' = 'answer') {
      const {opened, open} = gate();
      const when = `${what} ${name}`;
      held.set(when, opened);

      return () => act(open);
    },
    /**
     * Runs a hook or component; `current` is what it returned last. Of the components in that, only the one called
     * `child` runs too, for as long as React keeps it: `inner` is what it returned.
     */
    async render<P, T>(use: (props: P) => T, props: P, child?: string) {
      const seen = {} as {current: T; inner: unknown};

      const Child = ({el}: {el: El}) => {
        seen.inner = el.type(el.props);

        return null;
      };

      const Probe = ({value}: {value: P}) => {
        seen.current = use(value);
        const el = elements(seen.current).find(
          e => child && e.type.name === child,
        );

        return el ? React.createElement(Child, {key: el.key, el}) : null;
      };

      const root = createRoot(
        Object.assign(new EventTarget(), {
          nodeType: 1,
          nodeName: 'DIV',
          tagName: 'DIV',
          ownerDocument: Object.assign(new EventTarget(), {nodeType: 9}),
          textContent: '',
        }),
      );

      const rerender = (value: P) =>
        act(() => root.render(React.createElement(Probe, {value})));

      await rerender(props);
      t.after(() => act(() => root.unmount()));

      return Object.assign(seen, {rerender});
    },
  };
}
