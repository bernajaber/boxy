interface ModBridge {
  frame(): Window | null;
  nonce: string;
  modId: string;
  ready(): void;
  rpc(method: string, payload: unknown): Promise<unknown>;
  browserOpenModIds(): Promise<readonly string[] | undefined>;
  openBrowserTab(url: unknown): Promise<void>;
  reportUiError?(message: string): void;
}

/** Authenticate the frame, then authorize against the host, never the message. */
export function modMessageHandler(
  bridge: ModBridge,
): (event: MessageEvent) => Promise<void> {
  return async (event: MessageEvent) => {
    const frame = bridge.frame();
    if (!frame || event.source !== frame) return;
    const data = event.data as {
      __loopModNonce?: string;
      type?: string;
      reqId?: number;
      method?: string;
      payload?: unknown;
      message?: string;
    } | null;

    if (data?.__loopModNonce !== bridge.nonce) return;
    if (data.type === 'ready') return bridge.ready();

    if (data.type === 'ui-error' && typeof data.message === 'string') {
      bridge.reportUiError?.(data.message);

      return;
    }

    const response = {
      __loopModNonce: bridge.nonce,
      type: 'rpc-res',
      reqId: data.reqId,
    };

    try {
      let value: unknown;
      if (data.type === 'open-browser-tab') {
        // A panel may post directly, or have lost permission since it was rendered.
        const allowed = await bridge.browserOpenModIds();
        if (frame !== bridge.frame()) return;

        if (!allowed?.includes(bridge.modId)) {
          throw new Error('This mod requires the "browser.open" permission.');
        }

        await bridge.openBrowserTab(data.payload);
      } else if (data.type === 'rpc' && data.method) {
        value = await bridge.rpc(data.method, data.payload);
      } else return;
      if (frame === bridge.frame())
        frame.postMessage({...response, ok: true, value}, '*');
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      if (frame === bridge.frame())
        frame.postMessage({...response, ok: false, error}, '*');
    }
  };
}
