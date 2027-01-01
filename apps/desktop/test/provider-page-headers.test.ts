import assert from 'node:assert/strict';
import {join} from 'node:path';
import {afterEach, before, mock, test} from 'node:test';

import {act, createElement, type ComponentType} from 'react';
import type {Root} from 'react-dom/client';

const RENDERER = join(import.meta.dirname, '..', 'src', 'renderer', 'src');
const r = (p: string) => join(RENDERER, p);

const savedCredentials = [
  {
    id: 'cred-1',
    name: 'Proxy',
    providerId: 'custom',
    providerName: 'Custom endpoint',
    adapter: 'openai-compatible' as const,
    baseURL: 'https://proxy-a.test/v1',
    headerNames: ['X-Auth'],
    hasKey: false,
    status: 'connected' as const,
    modelCount: 1,
  },
];

let headerValue = 'token-1';
const updateCalls: Array<{id: string; update: Record<string, unknown>}> = [];
let rejectNextUpdate: Error | null = null;
const discoveryByToken: Record<string, Array<{id: string; name: string}>> = {
  'token-1': [{id: 'model-a', name: 'Model A'}],
  'token-2': [{id: 'model-b', name: 'Model B'}],
};

const fakeHost = {
  discoverCredentialModels: async () =>
    (discoveryByToken[headerValue] ?? []).map(m => ({
      ...m,
      providerId: 'custom',
      contextWindow: 128000,
      reasoning: 'none',
    })),
  getCatalog: async () => [],
  getCredentialHeaders: async () => ({'X-Auth': headerValue}),
};

mock.module(r('lib/host.ts'), {
  exports: {
    host: fakeHost,
    local: () => fakeHost,
    subscriptionSignIn: () => null,
  },
});

mock.module(r('app/claude-cli-update-store.ts'), {
  exports: {
    useClaudeCliUpdateState: () => ({status: null, updating: false}),
  },
});

mock.module(r('features/settings/provider-avatar.tsx'), {
  exports: {
    ProviderAvatar: () => null,
  },
});

mock.module(r('components/ui/tooltip.tsx'), {
  exports: {
    Tooltip: ({children}: {children: unknown}) => children,
    TooltipTrigger: ({children}: {children: unknown}) => children,
    TooltipContent: () => null,
  },
});

mock.module(r('components/ui/dropdown-menu.tsx'), {
  exports: {
    DropdownMenu: ({children}: {children: unknown}) => children,
    DropdownMenuTrigger: ({children}: {children: unknown}) => children,
    DropdownMenuContent: () => null,
    DropdownMenuItem: () => null,
  },
});

type Listener = (ev?: unknown) => void;

const node = (tag = 'DIV'): Record<string, unknown> => {
  const children: Array<Record<string, unknown>> = [];
  const listeners = new Map<string, Listener[]>();
  const el: Record<string, unknown> = {
    nodeType: 1,
    tagName: tag,
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    type: '',
    style: {},
    children,
    ownerDocument: doc,
    addEventListener(type: string, fn: Listener) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: Listener) {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter(f => f !== fn),
      );
    },
    dispatchEvent(ev: {type: string; preventDefault?: () => void}) {
      for (const fn of listeners.get(ev.type) ?? []) fn(ev);

      return true;
    },
    setAttribute(k: string, v: unknown) {
      el[k] = v;
    },
    removeAttribute(k: string) {
      delete el[k];
    },
    getAttribute(k: string) {
      return el[k];
    },
    appendChild(c: Record<string, unknown>) {
      children.push(c);

      return c;
    },
    insertBefore(
      c: Record<string, unknown>,
      ref?: Record<string, unknown> | null,
    ) {
      const idx = ref ? children.indexOf(ref) : -1;
      if (idx >= 0) children.splice(idx, 0, c);
      else children.push(c);

      return c;
    },
    removeChild(c: Record<string, unknown>) {
      const idx = children.indexOf(c);
      if (idx >= 0) children.splice(idx, 1);

      return c;
    },
    focus() {},
  };

  return el;
};

const doc = {
  nodeType: 9,
  addEventListener() {},
  removeEventListener() {},
  createElement: (tag: string) => node(tag.toUpperCase()),
  createElementNS: (_ns: string, tag: string) => node(tag.toUpperCase()),
  createTextNode: (text: string) => ({nodeType: 3, textContent: text}),
};

function textOf(n: Record<string, unknown>): string {
  const own = typeof n.textContent === 'string' ? n.textContent : '';
  const kids = ((n.children as Array<Record<string, unknown>>) ?? [])
    .map(textOf)
    .join('');

  return own + kids;
}

function findAll(
  rootNode: Record<string, unknown>,
  pred: (n: Record<string, unknown>) => boolean,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  if (pred(rootNode)) out.push(rootNode);

  for (const c of (rootNode.children as Array<Record<string, unknown>>) ?? []) {
    out.push(...findAll(c, pred));
  }

  return out;
}

let container: Record<string, unknown>;
let root: Root;
let ProviderPage: ComponentType<Record<string, unknown>>;

before(async () => {
  Object.assign(globalThis, {
    window: globalThis,
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: class {},
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const {createRoot} = await import('react-dom/client');
  ({ProviderPage} = (await import(
    r('features/settings/provider-page.tsx')
  )) as {ProviderPage: ComponentType<Record<string, unknown>>});

  container = node();
  root = createRoot(container as unknown as Element);
});

afterEach(() => {
  updateCalls.length = 0;
  rejectNextUpdate = null;
  headerValue = 'token-1';
});

function reactProps(n: Record<string, unknown>): Record<string, unknown> {
  const key = Object.keys(n).find(k => k.startsWith('__reactProps$'));

  return key ? ((n[key] as Record<string, unknown>) ?? {}) : {};
}

test('endpoint editor does not prefill old headers, keeps form open on error, and refreshes discovery on header rotation', async () => {
  await act(async () =>
    root.render(
      createElement(ProviderPage, {
        credential: savedCredentials[0],
        settings: {
          credentials: savedCredentials,
          models: [],
          catalog: [],
        },
        onBack() {},
        onModels: {
          add: async () => {},
          update: async () => {},
          remove: async () => {},
          select: async () => {},
        },
        onCredentials: {
          update: async (id: string, update: Record<string, unknown>) => {
            updateCalls.push({id, update});
            if (rejectNextUpdate) throw rejectNextUpdate;

            if (
              update.headers &&
              typeof (update.headers as Record<string, string>)['X-Auth'] ===
                'string'
            ) {
              headerValue = (update.headers as Record<string, string>)[
                'X-Auth'
              ]!;
            }
          },
          remove: async () => {},
          test: async () => {},
          signInSubscription: async () => {},
          cancelSignIn: async () => {},
          startChatGptSignIn: async () => ({url: ''}),
          completeChatGptSignIn: async () => {},
          cancelChatGptSignIn: async () => {},
          updateClaudeCli: async () => null,
        },
        run: async (fn: () => Promise<unknown>) => {
          try {
            await fn();
          } catch {}
        },
      }),
    ),
  );

  // Initial model discovery loaded Model A for token-1.
  assert.ok(textOf(container).includes('Model A'));

  // 1. Open Base URL Edit: old header value ("token-1") must NOT be prefilled in inputs.
  const editBtns = findAll(
    container,
    n => n.tagName === 'BUTTON' && textOf(n).trim() === 'Edit',
  );

  assert.ok(editBtns.length >= 2);
  await act(async () => {
    (reactProps(editBtns[0]!).onClick as (() => void) | undefined)?.();
  });

  const inputs = findAll(container, n => n.tagName === 'INPUT');
  assert.ok(
    inputs.length >= 3,
    'Expected URL input + empty header name/value inputs',
  );

  for (const inp of inputs) {
    assert.notEqual(inp.value, 'token-1');
  }

  // 2. Change URL to a distinct destination without headers: sends NO old values, keeps draft & cleaned IPC error on rejection.
  const urlInput = findAll(
    container,
    n => n.tagName === 'INPUT' && reactProps(n)['aria-label'] === 'Base URL',
  )[0]!;

  await act(async () => {
    (
      reactProps(urlInput).onChange as (ev: {
        target: {value: string};
        currentTarget: {value: string};
      }) => void
    )({
      target: {value: 'https://proxy-b.test/v1'},
      currentTarget: {value: 'https://proxy-b.test/v1'},
    });
  });

  rejectNextUpdate = new Error(
    "Error invoking remote method 'credential:update': Error: Re-enter or clear custom headers",
  );

  const form = findAll(container, n => n.tagName === 'FORM')[0]!;
  await act(async () => {
    (reactProps(form).onSubmit as (ev: {preventDefault(): void}) => void)({
      preventDefault() {},
    });
  });

  assert.equal(updateCalls.length, 1);
  assert.deepEqual(updateCalls[0]!.update, {
    baseURL: 'https://proxy-b.test/v1',
  });

  assert.ok(textOf(container).includes('Re-enter or clear custom headers'));
  assert.equal(
    textOf(container).includes('Error invoking remote method'),
    false,
    'Endpoint editor must strip Electron IPC wrapper from inline error',
  );

  assert.equal(
    reactProps(
      findAll(
        container,
        n =>
          n.tagName === 'INPUT' && reactProps(n)['aria-label'] === 'Base URL',
      )[0]!,
    ).value,
    'https://proxy-b.test/v1',
    'Draft URL must remain in the input after rejection',
  );

  // 3. Explicit clear on a distinct URL: sends {baseURL, headers: {}} atomically and closes.
  rejectNextUpdate = null;
  await act(async () => {
    (
      reactProps(
        findAll(
          container,
          n =>
            n.tagName === 'INPUT' && reactProps(n)['aria-label'] === 'Base URL',
        )[0]!,
      ).onChange as (ev: {
        target: {value: string};
        currentTarget: {value: string};
      }) => void
    )({
      target: {value: 'https://proxy-c.test/v1'},
      currentTarget: {value: 'https://proxy-c.test/v1'},
    });
  });

  const checkbox = findAll(
    container,
    n => n.tagName === 'INPUT' && reactProps(n).type === 'checkbox',
  )[0]!;

  await act(async () => {
    (
      reactProps(checkbox).onChange as (ev: {
        target: {checked: boolean};
      }) => void
    )({
      target: {checked: true},
    });
  });

  const formAfterCheck = findAll(container, n => n.tagName === 'FORM')[0]!;
  await act(async () => {
    (
      reactProps(formAfterCheck).onSubmit as (ev: {
        preventDefault(): void;
      }) => void
    )({
      preventDefault() {},
    });
  });

  assert.equal(updateCalls.length, 2);
  assert.deepEqual(updateCalls[1]!.update, {
    baseURL: 'https://proxy-c.test/v1',
    headers: {},
  });

  assert.equal(findAll(container, n => n.tagName === 'FORM').length, 0);

  // 4. Independent endpoint edit with replacement headers on a distinct URL: sends {baseURL, headers} atomically.
  const reopenUrlBtn = findAll(
    container,
    n => n.tagName === 'BUTTON' && textOf(n).trim() === 'Edit',
  )[0]!;

  await act(async () => {
    (reactProps(reopenUrlBtn).onClick as () => void)();
  });

  await act(async () => {
    (
      reactProps(
        findAll(
          container,
          n =>
            n.tagName === 'INPUT' && reactProps(n)['aria-label'] === 'Base URL',
        )[0]!,
      ).onChange as (ev: {
        target: {value: string};
        currentTarget: {value: string};
      }) => void
    )({
      target: {value: 'https://proxy-d.test/v1'},
      currentTarget: {value: 'https://proxy-d.test/v1'},
    });
  });

  await act(async () => {
    (
      reactProps(
        findAll(
          container,
          n =>
            n.tagName === 'INPUT' &&
            reactProps(n)['aria-label'] === 'Header name',
        )[0]!,
      ).onChange as (ev: {
        target: {value: string};
        currentTarget: {value: string};
      }) => void
    )({
      target: {value: 'X-Auth'},
      currentTarget: {value: 'X-Auth'},
    });
  });

  await act(async () => {
    (
      reactProps(
        findAll(
          container,
          n =>
            n.tagName === 'INPUT' &&
            reactProps(n)['aria-label'] === 'Header value',
        )[0]!,
      ).onChange as (ev: {
        target: {value: string};
        currentTarget: {value: string};
      }) => void
    )({
      target: {value: 'token-replacement'},
      currentTarget: {value: 'token-replacement'},
    });
  });

  await act(async () => {
    (
      reactProps(findAll(container, n => n.tagName === 'FORM')[0]!)
        .onSubmit as (ev: {preventDefault(): void}) => void
    )({preventDefault() {}});
  });

  assert.equal(updateCalls.length, 3);
  assert.deepEqual(updateCalls[2]!.update, {
    baseURL: 'https://proxy-d.test/v1',
    headers: {'X-Auth': 'token-replacement'},
  });

  assert.equal(findAll(container, n => n.tagName === 'FORM').length, 0);

  // 5. Custom headers Edit after endpoint replacement: change only the header value and save -> model list refreshes to Model B.
  const customEditBtn = findAll(
    container,
    n => n.tagName === 'BUTTON' && textOf(n).trim() === 'Edit',
  ).at(-1)!;

  await act(async () => {
    (reactProps(customEditBtn).onClick as () => void)();
  });

  await act(async () => {
    await new Promise(res => setTimeout(res, 0));
  });

  const valueInput = findAll(
    container,
    n =>
      n.tagName === 'INPUT' && reactProps(n)['aria-label'] === 'Header value',
  )[0]!;

  await act(async () => {
    (
      reactProps(valueInput).onChange as (ev: {
        target: {value: string};
        currentTarget: {value: string};
      }) => void
    )({
      target: {value: 'token-2'},
      currentTarget: {value: 'token-2'},
    });
  });

  const headerForm = findAll(container, n => n.tagName === 'FORM')[0]!;
  await act(async () => {
    await (
      reactProps(headerForm).onSubmit as (ev: {
        preventDefault(): void;
      }) => Promise<void>
    )({
      preventDefault() {},
    });
  });

  await act(async () => {
    await new Promise(res => setTimeout(res, 0));
  });

  assert.equal(updateCalls.length, 4, `textOf=${textOf(container)}`);
  assert.deepEqual(updateCalls[3]!.update, {headers: {'X-Auth': 'token-2'}});
  assert.ok(
    textOf(container).includes('Model B'),
    'Expected rotating header value with same name to refresh discovery to Model B',
  );
});
