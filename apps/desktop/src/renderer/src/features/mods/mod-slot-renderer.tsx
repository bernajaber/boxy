import type {
  ModRenderContext,
  ModUiRenderResult,
} from '@n8n-werk/protocol/host-api/mods';
import {checkView} from '@n8n-werk/protocol/host-api/views';
import {AlertCircleIcon, Loader2Icon, RefreshCwIcon} from 'lucide-react';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';

import {Button} from '@/components/ui/button';
import {ViewCard} from '@/features/views/view-card';
import {host, local, previewSrc} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';
import {cn} from '@/lib/utils';
import {useOpenWebLink} from '@/lib/web-link-context';

import {ModBoundary} from './mod-boundary';
import {modMessageHandler} from './mod-bridge';
import {frameGesture} from './mod-gesture';
import {useModUiContext} from './use-mod-ui';

/** A panel or page that couldn't be drawn: what happened, and another try. */
function SlotProblem({
  title,
  message,
  busy,
  onRetry,
  className,
}: {
  title: string;
  message: string;
  busy: boolean;
  onRetry: () => void;
  className?: string;
}) {
  return (
    <div
      role="alert"
      className={cn(
        'rounded-(--radius-control) border border-error-ink/25 bg-error-soft p-3 text-error-ink',
        className,
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-2 pt-0.5 font-medium type-small">
          <AlertCircleIcon
            size={14}
            aria-hidden="true"
            className="mt-0.5 shrink-0"
          />
          <span className="min-w-0 break-words">
            {title} couldn&apos;t load
          </span>
        </div>
        <Button
          size="sm"
          variant="ghost"
          aria-disabled={busy || undefined}
          aria-busy={busy || undefined}
          onClick={() => {
            if (!busy) onRetry();
          }}
          className="h-6 shrink-0 px-2 text-error-ink type-caption"
        >
          <RefreshCwIcon
            size={12}
            aria-hidden="true"
            className={cn(busy && 'motion-safe:animate-spin')}
          />
          Retry
        </Button>
      </div>
      <p className="mt-1 max-h-40 overflow-y-auto break-words opacity-90 type-caption">
        {message}
      </p>
    </div>
  );
}

const ROOT_THEME_VARS = [
  '--color-canvas',
  '--color-floor',
  '--color-surface',
  '--color-surface-soft',
  '--color-surface-card',
  '--color-surface-strong',
  '--color-ink',
  '--color-body',
  '--color-muted',
  '--color-muted-soft',
  '--color-hairline',
  '--color-hairline-soft',
  '--color-hairline-strong',
  '--color-primary',
  '--color-on-primary',
  '--color-attention-ink',
  '--color-selected',
  '--color-danger',
  '--color-success-ink',
  '--color-success-soft',
  '--color-info-ink',
  '--color-info-soft',
  '--color-warning-ink',
  '--color-warning-soft',
  '--color-error-ink',
  '--color-error-soft',
  '--radius-xs',
  '--radius-control',
  '--radius-card',
  '--radius-pill',
  '--font-sans',
  '--font-mono',
] as const;

function collectThemeVars(): {
  vars: Record<string, string>;
  colorMode: string;
} {
  const cs = getComputedStyle(document.documentElement);
  const vars: Record<string, string> = {};

  for (const name of ROOT_THEME_VARS) {
    const value = cs.getPropertyValue(name).trim();
    if (value) vars[name] = value;
  }

  // Map Tailwind @theme aliases that mod HTML commonly references.
  if (vars['--color-muted']) {
    vars['--color-muted-ink'] = vars['--color-muted'];
  }

  if (vars['--color-primary']) {
    vars['--color-accent'] = vars['--color-primary'];
  }

  if (vars['--color-attention-ink'] || vars['--color-primary']) {
    vars['--color-accent-ink'] =
      vars['--color-attention-ink'] ?? vars['--color-primary']!;
  }

  const colorMode = document.documentElement.dataset.colorMode || 'dark';

  return {vars, colorMode};
}

function SandboxedModHtml({
  threadId,
  modId,
  title,
  url,
  html,
  className,
}: {
  threadId?: string;
  modId: string;
  title: string;
  url?: string;
  html: string;
  className?: string;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const {subscribeEvent, openBrowserTab} = useModUiContext();
  const openWebLink = useOpenWebLink();
  const [nonce] = useState(() => {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);

    return `${modId}-${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}`;
  });

  const frameSrc = useMemo(() => {
    if (!url) return undefined;
    const base = previewSrc(url);
    const sep = base.includes('?') ? '&' : '?';

    return `${base}${sep}nonce=${encodeURIComponent(nonce)}`;
  }, [url, nonce]);

  const fallbackSrcDoc = useMemo(() => {
    if (frameSrc) return undefined;
    const meta = `<meta name="loop-mod-nonce" content="${nonce.replace(/"/g, '&quot;')}">`;

    if (/<head[^>]*>/i.test(html)) {
      return html.replace(
        /<head([^>]*)>/i,
        (_, attrs: string) => `<head${attrs}>${meta}`,
      );
    }

    return `${meta}${html}`;
  }, [frameSrc, html, nonce]);

  const pushTheme = useCallback(() => {
    const target = iframeRef.current?.contentWindow;
    if (!target) return;
    const {vars, colorMode} = collectThemeVars();
    // Sandboxed iframe (no allow-same-origin) has an opaque 'null' origin, so '*' is required;
    // the 128-bit per-mount nonce + e.source check authenticate the channel.
    target.postMessage(
      {__loopModNonce: nonce, type: 'theme', vars, colorMode},
      '*',
    );
  }, [nonce]);

  useEffect(() => {
    const onMessage = modMessageHandler({
      frame: () => iframeRef.current?.contentWindow ?? null,
      nonce,
      modId,
      ready: pushTheme,
      rpc: (method, payload) => host.modsRpc({id: modId, method, payload}),
      browserOpenModIds: async () =>
        (await host.modsUiList()).browserOpenModIds,
      openBrowserTab: async url => {
        if (!openBrowserTab) throw new Error('Browser unavailable.');
        await openBrowserTab(threadId, url);
      },
      userGesture: () => frameGesture(local(), iframeRef.current, nonce),
      openWebLink,
      reportUiError: message => {
        void host.modsReportUiError({id: modId, message}).catch(() => {});
      },
    });

    window.addEventListener('message', onMessage);

    const offEvt = subscribeEvent(modId, payload => {
      iframeRef.current?.contentWindow?.postMessage(
        {
          __loopModNonce: nonce,
          type: 'event',
          event: payload.event,
          data: payload.data,
        },
        '*',
      );
    });

    const mo = new MutationObserver(() => pushTheme());
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [
        'data-color-mode',
        'data-theme',
        'data-user-theme',
        'class',
      ],
    });

    return () => {
      window.removeEventListener('message', onMessage);
      offEvt();
      mo.disconnect();
    };
  }, [
    modId,
    nonce,
    subscribeEvent,
    pushTheme,
    threadId,
    openBrowserTab,
    openWebLink,
  ]);

  return (
    <iframe
      ref={iframeRef}
      title={title}
      sandbox="allow-scripts allow-forms"
      src={frameSrc}
      srcDoc={fallbackSrcDoc}
      onLoad={pushTheme}
      className={cn('h-full w-full border-0 bg-canvas', className)}
    />
  );
}

/**
 * Renders a mod-contributed panel or rail page. Supports both declarative `ViewSpec`
 * (rendered natively with `ViewCard`) and custom HTML inside a sandboxed `werk-preview:` iframe.
 */
export function ModSlotRenderer({
  modId,
  kind,
  slotId,
  title,
  context,
  className,
}: {
  modId: string;
  kind: 'panel' | 'rail' | 'artifact' | 'rail-sidebar';
  slotId: string;
  title: string;
  context?: ModRenderContext;
  className?: string;
}) {
  const {subscribeEvent, revision} = useModUiContext();
  const [rendered, setRendered] = useState<{
    result: ModUiRenderResult;
    /** What it was drawn for, which its buttons act on; behind `context` while the next one is drawn. */
    context: ModRenderContext;
  } | null>(null);

  const result = rendered?.result;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** Counts the buttons' finished actions; each draws the slot again, for the thread on screen by then. */
  const [actions, setActions] = useState(0);

  const paramsKey = useMemo(
    () => (context?.params ? JSON.stringify(context.params) : ''),
    [context?.params],
  );

  const resolvedWorkspaceId = context?.workspaceId ?? context?.projectId;
  const stableContext = useMemo<ModRenderContext>(
    () => ({
      threadId: context?.threadId,
      workspaceId: resolvedWorkspaceId,
      projectId: resolvedWorkspaceId,
      workspacePath: context?.workspacePath,
      branch: context?.branch,
      ...(context?.params ? {params: context.params} : {}),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      context?.threadId,
      resolvedWorkspaceId,
      context?.workspacePath,
      context?.branch,
      paramsKey,
    ],
  );

  // Only the latest request may show its answer: a slow one can finish after the thread or the mod changed.
  const requestRef = useRef(0);

  const draw = useCallback(async () => {
    const request = ++requestRef.current;

    const outcome = await host
      .modsUiRender({modId, kind, slotId, context: stableContext})
      .then(
        next => ({next, error: null}),
        (err: unknown) => ({next: null, error: ipcErrorMessage(err)}),
      );

    return () => {
      if (request !== requestRef.current) return;

      if (outcome.next) {
        setRendered({result: outcome.next, context: stableContext});
      }

      setError(outcome.error);
      setLoading(false);
    };
  }, [modId, kind, slotId, stableContext]);

  const load = useCallback(() => draw().then(show => show()), [draw]);

  const retry = () => {
    setLoading(true);
    void load();
  };

  useEffect(() => {
    void draw().then(show => show());

    return () => {
      requestRef.current += 1;
    };
  }, [draw, revision, actions]);

  // Declarative views draw again when the mod calls ctx.emit(...): once at a time, however many it sends.
  useEffect(() => {
    if (result?.kind !== 'view') return;
    let live = true;
    let drawing = false;
    let again = false;

    const off = subscribeEvent(modId, () => {
      again = true;
      if (drawing) return;
      drawing = true;

      void (async () => {
        while (live && again) {
          again = false;
          await load();
        }

        drawing = false;
      })();
    });

    return () => {
      live = false;
      off();
    };
  }, [modId, result?.kind, subscribeEvent, load]);

  const handleRpc = useCallback(
    async (
      method: string,
      payload?: unknown,
      formValues?: Record<string, unknown>,
    ) => {
      try {
        const merged =
          payload && typeof payload === 'object' && !Array.isArray(payload)
            ? {
                ...rendered?.context,
                ...(formValues ? {values: formValues} : {}),
                ...(payload as Record<string, unknown>),
              }
            : formValues
              ? {...rendered?.context, payload, values: formValues}
              : (payload ?? rendered?.context);

        await host.modsRpc({id: modId, method, payload: merged});
        setActions(n => n + 1);
      } catch (err) {
        notify(ipcErrorMessage(err) || `Action "${method}" failed`, 'error');
      }
    },
    [modId, rendered],
  );

  const viewCheck = useMemo(() => {
    if (result?.kind !== 'view') return null;

    return checkView(result.view.spec);
  }, [result]);

  const isRailHtml = kind === 'rail' && result?.kind === 'html';

  return (
    <ModBoundary
      name={modId}
      resetKey={result}
      fallback={
        <SlotProblem
          title={title}
          message="What it returned can't be shown."
          busy={loading}
          onRetry={retry}
          className="m-3"
        />
      }
    >
      <div
        data-mod-slot={`${kind}:${modId}:${slotId}`}
        className={cn(
          'flex h-full min-h-0 flex-col',
          kind === 'rail'
            ? isRailHtml
              ? 'h-full w-full'
              : 'mx-auto w-full max-w-[1040px] px-6 py-5'
            : 'p-3',
          className,
        )}
      >
        {kind === 'rail' && <h1 className="sr-only">{title}</h1>}
        {error ? (
          <SlotProblem
            title={title}
            message={error}
            busy={loading}
            onRetry={retry}
            className={cn(isRailHtml && 'm-4')}
          />
        ) : loading && !result ? (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center gap-2 py-6 text-muted-ink type-caption"
          >
            <Loader2Icon
              size={14}
              aria-hidden="true"
              className="motion-safe:animate-spin"
            />
            <span>Loading {title}…</span>
          </div>
        ) : result?.kind === 'view' ? (
          viewCheck && !viewCheck.ok ? (
            <SlotProblem
              title={title}
              message={viewCheck.problems.join(' · ')}
              busy={loading}
              onRetry={retry}
            />
          ) : (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <ViewCard
                // What was typed or picked for one thread isn't sent for another.
                key={JSON.stringify(rendered?.context)}
                callId={`mod:${modId}:${slotId}`}
                input={result.view}
                onRpc={handleRpc}
              />
            </div>
          )
        ) : result?.kind === 'html' ? (
          <SandboxedModHtml
            key={JSON.stringify([modId, rendered?.context.threadId])}
            threadId={rendered?.context.threadId}
            modId={modId}
            title={title}
            url={result.url}
            html={result.html}
            className={
              kind === 'rail'
                ? 'min-h-0 flex-1'
                : 'min-h-[240px] flex-1 rounded-(--radius-control) border border-hairline-soft'
            }
          />
        ) : null}
      </div>
    </ModBoundary>
  );
}
