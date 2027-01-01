import {randomBytes, timingSafeEqual} from 'node:crypto';
import {createServer, type Server} from 'node:http';

import {z} from 'zod';

/** Prefix emitted via console.debug by the diagnostic harness and intercepted by Electron's page-inspector. */
const MOD_CHECK_RPC_PREFIX = '__WERK_CHECK_RPC__';

/** One optional interactive step executed inside a mod HTML slot during `werk_mods check`. */
export const ModCheckStepSchema = z
  .object({
    click: z
      .string()
      .min(1)
      .max(240)
      .optional()
      .describe('CSS selector to click.'),
    fill: z
      .object({
        selector: z.string().min(1).max(240),
        value: z.string().max(4000),
      })
      .optional()
      .describe('Fill an input/textarea/select matching selector with value.'),
    waitFor: z
      .string()
      .min(1)
      .max(240)
      .optional()
      .describe('Wait until CSS selector matches an element (up to 4s).'),
    eval: z
      .string()
      .min(1)
      .max(2000)
      .optional()
      .describe('JavaScript expression evaluated in the mod document.'),
  })
  .refine(
    s =>
      Boolean(s.click) ||
      Boolean(s.fill) ||
      Boolean(s.waitFor) ||
      Boolean(s.eval),
    'Each check step must set one of click, fill, waitFor, or eval.',
  );

export type ModCheckStep = z.infer<typeof ModCheckStepSchema>;

export type ModCheckTheme = 'dark' | 'light';

/** Werk's real CSS theme tokens for offscreen dark/light mod checks. */
const MOD_CHECK_THEME_VARS: Record<ModCheckTheme, Record<string, string>> = {
  dark: {
    '--color-canvas': 'oklch(27% 0 89.88)',
    '--color-floor': 'oklch(27% 0 89.88)',
    '--color-surface': 'oklch(31% 0 89.88)',
    '--color-surface-soft': 'oklch(31.71% 0 89.88)',
    '--color-surface-card':
      'color-mix(in srgb, #ffffff 4%, oklch(31% 0 89.88))',
    '--color-surface-strong': 'oklch(38.67% 0 89.88)',
    '--color-ink': '#ffffff',
    '--color-body': '#ffffff',
    '--color-muted': 'oklch(92.19% 0 89.88)',
    '--color-muted-ink': 'oklch(92.19% 0 89.88)',
    '--color-muted-soft': 'oklch(79.21% 0 89.88)',
    '--color-hairline': 'rgb(255 255 255 / 15%)',
    '--color-hairline-soft': 'rgb(255 255 255 / 10%)',
    '--color-hairline-strong': 'rgb(255 255 255 / 20%)',
    '--color-primary': 'oklch(78.07% 0.136 5.02)',
    '--color-on-primary': 'oklch(20.46% 0 89.88)',
    '--color-attention-ink': 'oklch(78.07% 0.136 5.02)',
    '--color-selected': 'rgb(255 255 255 / 15%)',
    '--color-danger': 'oklch(80.53% 0.1109 19.78)',
    '--color-accent': 'oklch(78.07% 0.136 5.02)',
    '--color-accent-ink': 'oklch(78.07% 0.136 5.02)',
    '--color-success-ink': 'oklch(84% 0.12 155)',
    '--color-success-soft': 'oklch(76% 0.15 155 / 0.13)',
    '--color-info-ink': 'oklch(78% 0.12 240)',
    '--color-info-soft': 'oklch(70% 0.14 240 / 0.14)',
    '--color-warning-ink': 'oklch(83% 0.025 240)',
    '--color-warning-soft': 'oklch(76% 0.03 240 / 0.12)',
    '--color-error-ink': 'oklch(81% 0.13 15)',
    '--color-error-soft': 'oklch(71% 0.17 15 / 0.13)',
    '--radius-xs': '4px',
    '--radius-control': '8px',
    '--radius-card': '12px',
    '--radius-pill': '400px',
    '--font-sans':
      'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    '--font-mono':
      '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
  },
  light: {
    '--color-canvas': 'oklch(97.5% 0.002 90)',
    '--color-floor': 'oklch(95.5% 0.002 90)',
    '--color-surface': 'oklch(99.5% 0.001 90)',
    '--color-surface-soft': 'oklch(96% 0.002 90)',
    '--color-surface-card': 'oklch(94.5% 0.002 90)',
    '--color-surface-strong': 'oklch(92% 0.002 90)',
    '--color-ink': 'oklch(20.46% 0 89.88)',
    '--color-body': 'oklch(24% 0 89.88)',
    '--color-muted': 'oklch(44% 0 89.88)',
    '--color-muted-ink': 'oklch(44% 0 89.88)',
    '--color-muted-soft': 'oklch(53% 0 89.88)',
    '--color-hairline': 'rgb(0 0 0 / 9%)',
    '--color-hairline-soft': 'rgb(0 0 0 / 6%)',
    '--color-hairline-strong': 'rgb(0 0 0 / 16%)',
    '--color-primary': 'oklch(78.07% 0.136 5.02)',
    '--color-on-primary': 'oklch(20.46% 0 89.88)',
    '--color-attention-ink': 'oklch(52% 0.18 5)',
    '--color-selected': 'rgb(0 0 0 / 7%)',
    '--color-danger': 'oklch(44.46% 0.1774 26.79)',
    '--color-accent': 'oklch(78.07% 0.136 5.02)',
    '--color-accent-ink': 'oklch(52% 0.18 5)',
    '--color-success-ink': 'oklch(44.68% 0.1187 151.4)',
    '--color-success-soft': 'oklch(98.19% 0.0181 155.83)',
    '--color-info-ink': 'oklch(45% 0.14 245)',
    '--color-info-soft': 'oklch(52% 0.14 245 / 0.11)',
    '--color-warning-ink': 'oklch(44% 0.03 240)',
    '--color-warning-soft': 'oklch(50% 0.035 240 / 0.11)',
    '--color-error-ink': 'oklch(44.46% 0.1774 26.79)',
    '--color-error-soft': 'oklch(97.05% 0.0129 17.38)',
    '--radius-xs': '4px',
    '--radius-control': '8px',
    '--radius-card': '12px',
    '--radius-pill': '400px',
    '--font-sans':
      'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    '--font-mono':
      '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
  },
};

export interface ModCheckRpcBridge {
  url: string;
  token: string;
  rpcCount: () => number;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 512 * 1024;

/**
 * Starts a short-lived loopback HTTP server bound to 127.0.0.1:0 so Electron's offscreen
 * page-inspector (which runs in the main process) can forward live `n8nWerkMod.rpc()` calls
 * back to the host's `ModManager.callRpc` without relaxing the mod page's CSP.
 */
export async function startModCheckRpcBridge(
  callRpc: (method: string, payload: unknown) => Promise<unknown>,
): Promise<ModCheckRpcBridge> {
  const token = randomBytes(24).toString('hex');
  const expectedAuth = Buffer.from(`Bearer ${token}`);
  let count = 0;

  const server: Server = createServer((req, res) => {
    const authHeader = Buffer.from(req.headers.authorization ?? '');

    if (
      req.method !== 'POST' ||
      req.url !== '/rpc' ||
      authHeader.length !== expectedAuth.length ||
      !timingSafeEqual(authHeader, expectedAuth)
    ) {
      res.writeHead(403, {'content-type': 'application/json'});
      res.end(JSON.stringify({ok: false, error: 'Forbidden'}));

      return;
    }

    const chunks: Buffer[] = [];
    let bytes = 0;

    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= MAX_BODY_BYTES) chunks.push(chunk);
    });

    req.on('end', () => {
      if (bytes > MAX_BODY_BYTES) {
        res.writeHead(413, {'content-type': 'application/json'});
        res.end(JSON.stringify({ok: false, error: 'Payload too large'}));

        return;
      }

      void (async () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            method?: unknown;
            payload?: unknown;
          };

          if (typeof body.method !== 'string' || !body.method) {
            res.writeHead(400, {'content-type': 'application/json'});
            res.end(JSON.stringify({ok: false, error: 'Missing RPC method'}));

            return;
          }

          count++;
          const value = await callRpc(body.method, body.payload);
          res.writeHead(200, {'content-type': 'application/json'});
          res.end(JSON.stringify({ok: true, value}));
        } catch (err) {
          res.writeHead(200, {'content-type': 'application/json'});
          res.end(
            JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      })();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    url: `http://127.0.0.1:${port}/rpc`,
    token,
    rpcCount: () => count,
    close: () =>
      new Promise<void>(resolve => {
        server.close(() => resolve());
      }),
  };
}

/**
 * Injects a diagnostic-only bridge listener before the mod's scripts so that when the page is
 * loaded top-level in `page-inspector.ts` (where `window.parent === window`), `n8nWerkMod.rpc()`
 * messages are forwarded to Electron main via `console.debug(MOD_CHECK_RPC_PREFIX + ...)`,
 * theme tokens are applied immediately, and in-flight RPC counts are tracked for settling.
 */
export function injectModCheckPreamble(
  wrappedHtml: string,
  colorMode: ModCheckTheme,
): string {
  const varsJson = JSON.stringify(MOD_CHECK_THEME_VARS[colorMode]).replace(
    /</g,
    '\\u003c',
  );

  const prefixJson = JSON.stringify(MOD_CHECK_RPC_PREFIX);
  const modeJson = JSON.stringify(colorMode);

  const preamble = `<script data-werk-check-bridge>
(function(){
  var vars = ${varsJson};
  var mode = ${modeJson};
  var prefix = ${prefixJson};
  var root = document.documentElement;
  root.dataset.colorMode = mode;
  root.style.colorScheme = mode;
  if (mode === 'dark') root.classList.add('dark');
  for (var k in vars) {
    if (Object.prototype.hasOwnProperty.call(vars, k)) root.style.setProperty(k, vars[k]);
  }
  var state = window.__werkCheck = {
    ready: false,
    inFlight: 0,
    rpcTotal: 0,
    lastActivity: Date.now(),
    uiErrors: [],
    settled: function(timeoutMs) {
      var deadline = Date.now() + (timeoutMs || 8000);
      return new Promise(function(resolve) {
        function tick() {
          var quietFor = Date.now() - state.lastActivity;
          if ((state.inFlight === 0 && quietFor >= 220) || Date.now() >= deadline) {
            requestAnimationFrame(function() { requestAnimationFrame(function() { resolve(state); }); });
            return;
          }
          setTimeout(tick, 40);
        }
        setTimeout(tick, 80);
      });
    }
  };
  window.addEventListener('message', function(e) {
    var d = e.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'ready') {
      state.ready = true;
      state.lastActivity = Date.now();
      window.postMessage({ __loopModNonce: d.__loopModNonce || '', type: 'theme', vars: vars, colorMode: mode }, '*');
      return;
    }
    if (d.type === 'rpc') {
      state.inFlight++;
      state.rpcTotal++;
      state.lastActivity = Date.now();
      try {
        console.debug(prefix + JSON.stringify({
          nonce: d.__loopModNonce || '',
          reqId: d.reqId,
          method: d.method,
          payload: d.payload
        }));
      } catch (err) {
        state.inFlight = Math.max(0, state.inFlight - 1);
        window.postMessage({
          __loopModNonce: d.__loopModNonce || '',
          type: 'rpc-res',
          reqId: d.reqId,
          ok: false,
          error: 'Could not serialize RPC payload'
        }, '*');
      }
      return;
    }
    if (d.type === 'rpc-res') {
      state.inFlight = Math.max(0, state.inFlight - 1);
      state.lastActivity = Date.now();
      return;
    }
    if (d.type === 'ui-error' && d.message) {
      state.uiErrors.push(String(d.message));
    }
  });
})();
</script>`;

  if (/<head[^>]*>/i.test(wrappedHtml)) {
    return wrappedHtml.replace(
      /<head([^>]*)>/i,
      (_, attrs: string) => `<head${attrs}>${preamble}`,
    );
  }

  return `${preamble}${wrappedHtml}`;
}

/**
 * Wraps the base page-check script so it waits for live mod RPCs to settle, runs optional
 * interactive steps (click, fill, waitFor, eval), waits for follow-up RPCs, and returns
 * combined errors, issues, rendered text, and step results.
 */
export function buildModCheckScript(
  baseCheckScript: string,
  steps: readonly ModCheckStep[] = [],
): string {
  const stepsJson = JSON.stringify(steps).replace(/</g, '\\u003c');

  return `(async () => {
    const check = window.__werkCheck;
    if (check && typeof check.settled === 'function') {
      await check.settled(8000);
    }
    const steps = ${stepsJson};
    const stepResults = [];
    const stepErrors = [];
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      try {
        if (s.waitFor) {
          const deadline = Date.now() + 4000;
          let found = null;
          while (Date.now() < deadline) {
            found = document.querySelector(s.waitFor);
            if (found) break;
            await new Promise(r => setTimeout(r, 50));
          }
          if (!found) throw new Error('waitFor timed out: ' + s.waitFor);
          stepResults.push('step ' + (i + 1) + ': waitFor ' + s.waitFor + ' ok');
        }
        if (s.fill) {
          const el = document.querySelector(s.fill.selector);
          if (!el) throw new Error('fill selector not found: ' + s.fill.selector);
          el.focus?.();
          el.value = s.fill.value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          stepResults.push('step ' + (i + 1) + ': fill ' + s.fill.selector + ' ok');
        }
        if (s.click) {
          const el = document.querySelector(s.click);
          if (!el) throw new Error('click selector not found: ' + s.click);
          el.click();
          stepResults.push('step ' + (i + 1) + ': click ' + s.click + ' ok');
        }
        if (s.eval) {
          const val = await (0, eval)('(' + s.eval + ')');
          const summary = val === undefined ? 'undefined' : JSON.stringify(val);
          stepResults.push('step ' + (i + 1) + ': eval -> ' + String(summary).slice(0, 240));
        }
        if (check && typeof check.settled === 'function') {
          await check.settled(4000);
        }
      } catch (err) {
        const msg = 'step ' + (i + 1) + ' failed: ' + (err && err.message ? err.message : String(err));
        stepErrors.push(msg);
        stepResults.push(msg);
      }
    }
    const base = await (${baseCheckScript});
    const uiErrors = (check && Array.isArray(check.uiErrors)) ? check.uiErrors : [];
    const pendingErrors = (check && check.inFlight > 0)
      ? ['Timed out waiting for ' + check.inFlight + ' pending mod RPC call(s).']
      : [];
    const errors = [...(base?.errors || []), ...uiErrors, ...stepErrors, ...pendingErrors];
    return {
      ...(base || {}),
      errors,
      stepResults,
    };
  })()`;
}
