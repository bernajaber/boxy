import {mkdirSync} from 'node:fs';

import {
  DESKTOP_HEIGHT,
  previewHttpUrl,
} from '@n8n-werk/protocol/host-api/preview';
import type {
  Browser,
  BrowserContext,
  Frame,
  LaunchOptions,
  Page,
} from 'playwright-core';

import {
  evaluateExpression,
  findScript,
  readScript,
  toUrl,
} from '../browser-scripts';
import type {PageInspector} from '../canvas/canvas-check';
import type {BrowserControl, BrowserPage} from '../env';

/** Longest a page may take to load, as in the app's browser. */
const LOAD_TIMEOUT_MS = 30_000;
/** How long an action waits to see whether it started a navigation, and then for the new page to load. */
const NAV_DETECT_MS = 250;
const SETTLE_MS = 5_000;
const WAIT_FOR_DEFAULT_MS = 5_000;
/** The size the app's browser lays out a page it isn't showing at. */
const VIEWPORT = {width: 1280, height: 800};
/** Longest a page check may take; past it the page is shown unchecked. */
const INSPECT_TIMEOUT_MS = 15_000;
/** Max width of the check's screenshot, as the app's. */
const CAPTURE_WIDTH = 960;
/** Where a checked page's preview files are served from: an origin of its own that never reaches the network. */
const PREVIEW_ORIGIN = 'http://loop-preview.localhost';

const INSTALL_HINT =
  'No Chromium for the browser tools: run `npx playwright-core install chromium`, or install Google Chrome.';

/** Chromium from Playwright's cache, else the installed Google Chrome. */
async function launchWith<T>(
  launch: (options: LaunchOptions) => Promise<T>,
  options: LaunchOptions,
): Promise<T> {
  try {
    return await launch(options);
  } catch (err) {
    if (!/Executable doesn't exist|install/i.test(String(err))) throw err;

    return launch({...options, channel: 'chrome'}).catch(() => {
      throw new Error(INSTALL_HINT);
    });
  }
}

export interface PlaywrightBrowserOptions {
  /** The browser's profile, so sign-ins persist between runs: `<dataDir>/cli-browser`. */
  profileDir: string;
  /** Which `file:` addresses aren't loaded, in a frame or after a redirect either. */
  refuses?: (url: string) => boolean;
  /** Without a window: where there's no display, or when asked. */
  headless: boolean;
  /** Serves the preview scheme for page checks (the host's `previewHandler`). */
  preview?: (req: Request) => Promise<Response>;
}

/** One thread's tab in the browser, with the refs its reads handed out. */
interface Tab {
  page: Page;
  nextRef: number;
  pageFirstRef: number;
}

/**
 * The browser tools and page checks for a host without the app, on Playwright's Chromium: one persistent profile with a
 * tab per thread, launched on first use, and a headless browser for checking pages out of sight. Runs the same page
 * scripts as the app's browser, so refs and reads look the same.
 */
export class PlaywrightBrowser {
  private context?: Promise<BrowserContext>;
  private inspector?: Promise<Browser>;
  private readonly tabs = new Map<string, Promise<Tab>>();
  private closed = false;
  private blankTaken = false;

  constructor(private readonly options: PlaywrightBrowserOptions) {}

  private async ensureContext(): Promise<BrowserContext> {
    if (this.closed) throw new Error('The browser is closed.');
    this.context ??= (async () => {
      const {chromium} = await import('playwright-core');
      mkdirSync(this.options.profileDir, {recursive: true});
      const context = await launchWith(
        options =>
          chromium.launchPersistentContext(this.options.profileDir, {
            ...options,
            viewport: VIEWPORT,
          }),
        {headless: this.options.headless},
      );

      await this.refuseFiles(context);

      // Closed by the user (the window) or crashed: the next call launches it again.
      context.on('close', () => {
        this.context = undefined;
        this.blankTaken = false;
        this.tabs.clear();
      });

      return context;
    })().catch(err => {
      this.context = undefined;
      throw err;
    });

    return this.context;
  }

  /**
   * Asks `refuses` about each file the browser loads: in any tab or window, and in frames that run in a process of their
   * own. Playwright's own `route` would turn off the cache for every page.
   */
  private async refuseFiles(context: BrowserContext) {
    const {refuses} = this.options;
    if (!refuses) return;
    const cdp = await context.browser()!.newBrowserCDPSession();

    cdp.on('Fetch.requestPaused', ({requestId, request}) => {
      const answer = refuses(request.url)
        ? cdp.send('Fetch.failRequest', {
            requestId,
            errorReason: 'BlockedByClient',
          })
        : cdp.send('Fetch.continueRequest', {requestId});

      // The page can be gone by now.
      answer.catch(() => undefined);
    });

    await cdp.send('Fetch.enable', {patterns: [{urlPattern: 'file:*'}]});
  }

  private tab(threadId: string): Promise<Tab> {
    let tab = this.tabs.get(threadId);

    if (!tab) {
      tab = (async () => {
        const context = await this.ensureContext();
        // The window opens with a blank page: the first thread takes it.
        const blank = this.blankTaken
          ? undefined
          : context.pages().find(p => p.url() === 'about:blank');

        this.blankTaken = true;
        const page = blank ?? (await context.newPage());
        const state: Tab = {page, nextRef: 0, pageFirstRef: 1};

        page.on('framenavigated', frame => {
          if (frame === page.mainFrame())
            state.pageFirstRef = state.nextRef + 1;
        });

        page.on('close', () => {
          if (this.tabs.get(threadId) === tab) this.tabs.delete(threadId);
        });

        return state;
      })();

      tab.catch(() => this.tabs.delete(threadId));
      this.tabs.set(threadId, tab);
    }

    return tab;
  }

  /** The thread's tab, as the agent's browser tools drive it. */
  forThread(threadId: string): BrowserControl {
    const info = async (page: Page): Promise<BrowserPage> => {
      let title = '';

      try {
        title = await page.title();
      } catch (err) {
        if (/Execution context was destroyed|navigat/i.test(String(err))) {
          await page
            .waitForLoadState('domcontentloaded', {timeout: SETTLE_MS})
            .catch(() => undefined);

          title = await page.title().catch(() => '');
        }
      }

      return {url: page.url(), title};
    };

    /** Runs an action and waits for any navigation it starts to load, as the app's browser does. */
    const runAndSettle = async (page: Page, action: () => Promise<unknown>) => {
      let requested = false;
      let navigated = false;
      let loaded = false;
      let resolveDetect: (() => void) | null = null;
      let resolveNavigated: (() => void) | null = null;

      const onRequest = (req: {
        isNavigationRequest: () => boolean;
        frame: () => unknown;
      }) => {
        if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
          requested = true;
          resolveDetect?.();
        }
      };

      const onFrameNavigated = (frame: unknown) => {
        if (frame === page.mainFrame()) {
          navigated = true;
          loaded = false;
          resolveDetect?.();
          resolveNavigated?.();
        }
      };

      const onLoad = () => {
        if (navigated) loaded = true;
      };

      page.on('request', onRequest);
      page.on('framenavigated', onFrameNavigated);
      page.on('load', onLoad);

      try {
        await action();

        if (!requested && !navigated) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, NAV_DETECT_MS);

            resolveDetect = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        }

        if (requested && !navigated) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, SETTLE_MS);

            resolveNavigated = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        }
      } finally {
        resolveDetect = null;
        resolveNavigated = null;
        page.off('request', onRequest);
        page.off('framenavigated', onFrameNavigated);
        page.off('load', onLoad);
      }

      if ((requested || navigated) && !loaded) {
        await page
          .waitForLoadState('load', {timeout: SETTLE_MS})
          .catch(() => undefined);
      }
    };

    /** Runs a page script; a navigation it starts isn't an error. */
    const run = async (
      page: Page | Frame,
      script: string,
    ): Promise<unknown> => {
      try {
        return await page.evaluate(script);
      } catch (err) {
        if (/Execution context was destroyed|navigat/i.test(String(err)))
          return undefined;
        throw new Error(
          String((err as Error).message ?? err).replace(
            /^(?:page|frame)\.evaluate: (Error: )?/,
            '',
          ),
        );
      }
    };

    const reveal = (page: Page) => {
      if (!this.options.headless) void page.bringToFront().catch(() => {});
    };

    return {
      open: async url => {
        const {page} = await this.tab(threadId);
        reveal(page);
        await page.goto(toUrl(url), {
          waitUntil: 'domcontentloaded',
          timeout: LOAD_TIMEOUT_MS,
        });

        await page
          .waitForLoadState('load', {timeout: SETTLE_MS})
          .catch(() => undefined);

        return info(page);
      },
      read: async selector => {
        const tab = await this.tab(threadId);
        const result = (await run(
          tab.page,
          readScript(tab.nextRef, selector),
        )) as {text: string; nextRef: number} | undefined;

        if (result) tab.nextRef = result.nextRef;

        return {
          page: await info(tab.page),
          text: result?.text || '(The page has no text.)',
        };
      },
      click: async target => {
        const tab = await this.tab(threadId);
        await runAndSettle(tab.page, () =>
          run(
            tab.page,
            `(() => { const el = ${findScript(target, tab.pageFirstRef, tab.nextRef)}; el.focus?.(); el.click(); })()`,
          ),
        );

        return info(tab.page);
      },
      type: async (target, text, submit) => {
        const tab = await this.tab(threadId);
        const {page} = tab;
        const needsInsert = (await run(
          page,
          `(() => {
        const el = ${findScript(target, tab.pageFirstRef, tab.nextRef)};
        el.focus();
        if (el.isContentEditable) { el.textContent = ''; return true; }
        const val = ${JSON.stringify(text)};
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (!setter) return true;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', {bubbles: true}));
        el.dispatchEvent(new Event('change', {bubbles: true}));
        return false;
      })()`,
        )) as boolean;

        if (needsInsert) {
          await page.keyboard.insertText(text);
          await run(
            page,
            `(() => { document.activeElement?.dispatchEvent(new Event('change', {bubbles: true})); })()`,
          );
        }

        if (submit) {
          await runAndSettle(page, async () => {
            const submitted = (await run(
              page,
              `(() => {
                const el = document.activeElement;
                if (el && el.form && typeof el.form.requestSubmit === 'function') {
                  el.form.requestSubmit();
                  return true;
                }
                return false;
              })()`,
            )) as boolean | undefined;

            if (submitted === false) await page.keyboard.press('Enter');
          });
        }

        return info(page);
      },
      go: async where => {
        const {page} = await this.tab(threadId);
        const options = {
          waitUntil: 'domcontentloaded' as const,
          timeout: LOAD_TIMEOUT_MS,
        };

        if (where === 'back') await page.goBack(options);
        else if (where === 'forward') await page.goForward(options);
        else await page.reload(options);

        return info(page);
      },
      waitFor: async (selector, timeoutMs = WAIT_FOR_DEFAULT_MS) => {
        const {page} = await this.tab(threadId);
        const ms = Math.max(100, Math.min(timeoutMs, LOAD_TIMEOUT_MS));

        await page
          .waitForSelector(selector, {state: 'attached', timeout: ms})
          .catch(() => {
            throw new Error(`Timed out after ${ms}ms waiting for ${selector}.`);
          });

        return info(page);
      },
      evaluate: async (script, frame) => {
        const {page} = await this.tab(threadId);
        const target =
          frame === undefined
            ? page.mainFrame()
            : page
                .frames()
                .find((f, i) =>
                  typeof frame === 'number'
                    ? i === frame
                    : f.url().includes(frame) || f.name().includes(frame),
                );

        if (!target) throw new Error(`No frame matches ${frame}.`);
        const value = await run(target, evaluateExpression(script));

        return value === undefined
          ? 'undefined'
          : JSON.stringify(value, null, 2);
      },
      frames: async () => {
        const tab = await this.tabs.get(threadId);

        return (tab?.page.frames() ?? []).map((frame, index) => ({
          index,
          url: frame.url(),
          name: frame.name(),
        }));
      },
      screenshot: async () => {
        const tab = this.tabs.get(threadId);
        if (!tab) return null;
        const {page} = await tab;
        reveal(page);

        return page.screenshot({type: 'png'}).catch(() => null);
      },
    };
  }

  /** Draws a page out of sight, sandboxed to its preview files, and runs a check in it: the app's hidden window. */
  readonly inspectPage: PageInspector = async ({
    url,
    width,
    script,
    capture,
    modRpcBridge,
  }) => {
    const preview = this.options.preview;
    if (!preview || this.closed) return null;

    let page: Page | undefined;
    let done = false;

    const timer = new Promise<null>(resolve =>
      setTimeout(() => resolve(null), INSPECT_TIMEOUT_MS).unref(),
    );

    try {
      return await Promise.race([
        (async () => {
          this.inspector ??= import('playwright-core')
            .then(({chromium}) =>
              launchWith(options => chromium.launch(options), {headless: true}),
            )
            .catch(err => {
              this.inspector = undefined;
              throw err;
            });

          const browser = await this.inspector;
          page = await browser.newPage({
            viewport: {width, height: DESKTOP_HEIGHT},
          });

          if (done) {
            await page.close().catch(() => {});
            throw new Error('Timed out.');
          }

          if (modRpcBridge) {
            const MOD_CHECK_RPC_PREFIX = '__WERK_CHECK_RPC__';
            page.on('console', msg => {
              const text = msg.text();
              if (!text.startsWith(MOD_CHECK_RPC_PREFIX)) return;

              void (async () => {
                let req: {
                  nonce?: string;
                  reqId?: number;
                  method?: string;
                  payload?: unknown;
                };

                try {
                  const parsed = JSON.parse(
                    text.slice(MOD_CHECK_RPC_PREFIX.length),
                  ) as unknown;

                  if (
                    !parsed ||
                    typeof parsed !== 'object' ||
                    Array.isArray(parsed)
                  ) {
                    return;
                  }

                  req = parsed as {
                    nonce?: string;
                    reqId?: number;
                    method?: string;
                    payload?: unknown;
                  };
                } catch {
                  return;
                }

                let reply: {ok: boolean; value?: unknown; error?: string};

                try {
                  const res = await fetch(modRpcBridge.url, {
                    method: 'POST',
                    headers: {
                      'content-type': 'application/json',
                      authorization: `Bearer ${modRpcBridge.token}`,
                    },
                    body: JSON.stringify({
                      method: req.method,
                      payload: req.payload,
                    }),
                  });

                  reply = (await res.json()) as {
                    ok: boolean;
                    value?: unknown;
                    error?: string;
                  };
                } catch (err) {
                  reply = {
                    ok: false,
                    error: err instanceof Error ? err.message : String(err),
                  };
                }

                if (!page || page.isClosed()) return;

                await page
                  .evaluate(
                    data =>
                      (
                        globalThis as unknown as {
                          postMessage?: (d: unknown, o: string) => void;
                        }
                      ).postMessage?.(data, '*'),
                    {
                      __loopModNonce: req.nonce ?? '',
                      type: 'rpc-res',
                      reqId: req.reqId,
                      ok: Boolean(reply.ok),
                      value: reply.value,
                      error: reply.error,
                    },
                  )
                  .catch(() => {});
              })();
            });
          }

          // No network: only the preview's own files load.
          await page.route('**/*', route => route.abort());
          await page.route(`${PREVIEW_ORIGIN}/**`, async route => {
            const req = route.request();

            try {
              const res = await preview(
                new Request(req.url(), {
                  method: req.method(),
                  headers: req.headers(),
                }),
              );

              await route.fulfill({
                status: res.status,
                headers: Object.fromEntries(res.headers),
                body: Buffer.from(await res.arrayBuffer()),
              });
            } catch {
              await route.abort().catch(() => {});
            }
          });

          await page.goto(previewHttpUrl(url, PREVIEW_ORIGIN), {
            timeout: INSPECT_TIMEOUT_MS,
          });

          const result = (await page.evaluate(script)) as {
            errors?: unknown;
            issues?: unknown;
            text?: unknown;
            stepResults?: unknown;
          };

          let screenshot: Uint8Array | undefined;

          if (capture) {
            const png = await page.screenshot({type: 'png'}).catch(() => null);

            if (png)
              screenshot = new Uint8Array(
                width > CAPTURE_WIDTH
                  ? await (
                      await import('sharp')
                    )
                      .default(png)
                      .resize({width: CAPTURE_WIDTH})
                      .png()
                      .toBuffer()
                  : png,
              );
          }

          const list = (v: unknown) =>
            Array.isArray(v) ? v.map(String).slice(0, 10) : [];

          return {
            errors: list(result?.errors),
            issues: list(result?.issues),
            ...(typeof result?.text === 'string' && {text: result.text}),
            ...(Array.isArray(result?.stepResults) && result.stepResults.length
              ? {stepResults: result.stepResults.map(String).slice(0, 20)}
              : {}),
            ...(screenshot && {screenshot}),
          };
        })(),
        timer,
      ]);
    } catch {
      return null;
    } finally {
      done = true;
      await page?.close().catch(() => {});
    }
  };

  /** Closes both browsers; what's open now is lost, the profile's sign-ins stay. */
  async close(): Promise<void> {
    this.closed = true;
    const [context, inspector] = [this.context, this.inspector];
    this.context = undefined;
    this.inspector = undefined;
    this.tabs.clear();
    await Promise.all([
      context?.then(c => c.close()).catch(() => {}),
      inspector?.then(b => b.close()).catch(() => {}),
    ]);
  }
}
