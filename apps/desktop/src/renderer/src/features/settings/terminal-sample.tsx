import {FitAddon} from '@xterm/addon-fit';
import {Terminal} from '@xterm/xterm';

import '@xterm/xterm/css/xterm.css';
import {type ReactElement, useEffect, useRef} from 'react';

import {installTerminalRendering} from '@/features/terminal/terminal-rendering';
import {terminalOptions} from '@/features/terminal/xterm-style';
import {subscribeTerminalSettings} from '@/lib/terminal-settings';
import {subscribeTheme} from '@/lib/theme';

const PROMPT = '\x1b[34m~/Projects/boxy \x1b[32m\ue0a0 main \x1b[35m❯\x1b[0m ';
const SAMPLE_ROWS = 3;

/** Show the live terminal font, padding, cursor, and colors without starting a shell. */
export function TerminalSample(): ReactElement {
  const frameRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const frame = frameRef.current;
    const host = hostRef.current;
    if (!frame || !host) return;

    const initial = terminalOptions();
    const sample = new Terminal({
      ...initial,
      cols: 48,
      rows: SAMPLE_ROWS,
      scrollback: 0,
      disableStdin: true,
      cursorInactiveStyle: initial.cursorStyle,
    });

    const fit = new FitAddon();
    sample.loadAddon(fit);
    sample.open(host);

    const rendering = installTerminalRendering(sample, frame, true);

    let disposed = false;

    const fitCols = () => {
      if (disposed || !host.isConnected || host.clientWidth === 0) return;

      let dims;

      try {
        dims = fit.proposeDimensions();
      } catch {
        // xterm's renderService.dimensions throws if the renderer isn't ready or was disposed.
        return;
      }

      if (dims && Number.isFinite(dims.cols) && dims.cols >= 20) {
        if (dims.cols !== sample.cols || sample.rows !== SAMPLE_ROWS) {
          sample.resize(dims.cols, SAMPLE_ROWS);
        }
      }
    };

    const writeSample = () => {
      // Enter the alternate screen to show the cursor without taking keyboard focus.
      sample.write(
        `\x1b[?1049h\x1b[2J\x1b[H${PROMPT}pnpm test\r\n\x1b[32m✓\x1b[0m 12 tests passed    => !==\r\n${PROMPT}`,
      );
    };

    fitCols();
    writeSample();

    const apply = () => {
      if (disposed) return;
      const next = terminalOptions();
      const metricsChanged =
        sample.options.fontFamily !== next.fontFamily ||
        sample.options.fontSize !== next.fontSize ||
        sample.options.fontWeight !== next.fontWeight ||
        sample.options.fontWeightBold !== next.fontWeightBold ||
        sample.options.lineHeight !== next.lineHeight;

      sample.options = {
        ...next,
        cursorInactiveStyle: next.cursorStyle,
      };

      rendering.update();

      if (metricsChanged) {
        fitCols();
        rendering.refresh();
      }
    };

    const observer = new ResizeObserver(() => fitCols());
    observer.observe(host);

    const offSettings = subscribeTerminalSettings(apply);
    const offTheme = subscribeTheme(apply);

    return () => {
      disposed = true;
      observer.disconnect();
      offTheme();
      offSettings();
      rendering.dispose();
      sample.dispose();
    };
  }, []);

  return (
    <div className="py-4">
      <div
        inert
        ref={frameRef}
        className="overflow-hidden rounded-[6px] border border-hairline"
      >
        <div ref={hostRef} className="w-full overflow-hidden" />
      </div>
    </div>
  );
}
