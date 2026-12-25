import {TelemetryProvider} from '@n8n-werk/telemetry/react';
import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';

import {Toaster} from '@/components/ui/sonner';
import {TooltipProvider} from '@/components/ui/tooltip';
import {applyAccessibility} from '@/lib/accessibility';
import {host, local} from '@/lib/host';
import {applyIconTheme} from '@/lib/icon-theme';
import {showScrollbarsWhileScrolling} from '@/lib/scrollbars';
import {telemetry, TelemetrySync} from '@/lib/telemetry';
import {loadTerminalDefaults} from '@/lib/terminal-defaults';
import {applyTheme} from '@/lib/theme';
import {installTitleBarOverlaySync} from '@/lib/titlebar-overlay';
import {loadViewState} from '@/lib/view-state';

import {App} from './app/app';
import {AppErrorBoundary, StartupError} from './app/app-error-boundary';

import './styles/index.css';

document.body.dataset.platform = host.platform;

const syncVisibility = () => {
  document.documentElement.toggleAttribute(
    'data-window-hidden',
    document.hidden,
  );
};

syncVisibility();
document.addEventListener('visibilitychange', syncVisibility);
// macOS hides the traffic lights in full screen, so the bar drops the space it keeps for them.
local()?.onFullscreenChanged(on => {
  document.body.toggleAttribute('data-fullscreen', on);
});

// Escape pressed in a PDF's frame, which keeps its keys: replay it on the frame's element, so whatever shows the PDF
// (a dialog, a file tab) handles it as if the key had reached the app.
local()?.onFrameEscape(() => {
  (document.activeElement ?? document.body).dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    }),
  );
});

applyAccessibility();
applyTheme();
installTitleBarOverlaySync();
applyIconTheme();
showScrollbarsWhileScrolling();
// Pre-warm local terminal appearance in the background so the first terminal tab opens immediately.
void loadTerminalDefaults();

// The first start with the local server copies every thread into its database before the host answers; say so
// rather than show a blank window.
const root = document.getElementById('root')!;

if ((window.n8nWerk ?? window.n8nLoop)?.movingData) {
  root.innerHTML =
    '<div style="height:100vh;display:grid;place-items:center;font:13px system-ui;color:GrayText;background:Canvas;color-scheme:light dark;-webkit-app-region:drag">Moving your data into the new storage. This takes a few seconds, once.</div>';
}

let startupError: Error | null = null;

try {
  // Drafts and where each place was left come from the host, and the app reads them as it renders.
  await loadViewState();
} catch (err) {
  console.error("Couldn't connect to host on startup:", err);
  telemetry.captureError(err, {error_source: 'startup', handled: true});
  startupError = err instanceof Error ? err : new Error(String(err));
}

root.replaceChildren();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <TelemetryProvider client={telemetry}>
      {startupError ? (
        <StartupError error={startupError} />
      ) : (
        <AppErrorBoundary>
          <TelemetrySync />
          <TooltipProvider>
            <App />
            <Toaster />
          </TooltipProvider>
        </AppErrorBoundary>
      )}
    </TelemetryProvider>
  </StrictMode>,
);
