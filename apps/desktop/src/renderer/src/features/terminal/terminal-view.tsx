import {HOST_TERMINAL_PREFIX} from '@n8n-werk/protocol/host-api/capabilities';
import type {TerminalSnapshot} from '@n8n-werk/protocol/host-api/types';
import {FitAddon} from '@xterm/addon-fit';
import {SearchAddon} from '@xterm/addon-search';
import {Unicode11Addon} from '@xterm/addon-unicode11';
import {WebLinksAddon} from '@xterm/addon-web-links';

import '@xterm/xterm/css/xterm.css';
import {Terminal} from '@xterm/xterm';
import {
  type ReactElement,
  useEffect,
  useRef,
  useState,
  useLayoutEffect,
} from 'react';

import {useArtifacts} from '@/features/artifacts/context';
import {subscribeAccessibility} from '@/lib/accessibility';
import {hasFocusProtectedOverlay} from '@/lib/focus';
import {host, local, terminals} from '@/lib/host';
import {
  getTerminalSettings,
  subscribeTerminalSettings,
} from '@/lib/terminal-settings';
import {subscribeTheme} from '@/lib/theme';
import {cn} from '@/lib/utils';

import {matchesShortcut} from '../../../../shared/shortcuts';
import {
  encodeTerminalKeyBinding,
  matchTerminalKeyBinding,
} from '../../../../shared/terminal-keys';
import {installTerminalInteraction} from './terminal-interaction';
import {createFileLinkProvider, openTerminalUrl} from './terminal-links';
import {registerTerminalOscHandlers} from './terminal-osc';
import {installTerminalRendering} from './terminal-rendering';
import {TerminalSearchBar} from './terminal-search';
import {terminalOptions} from './xterm-style';

function isMacPlatform(): boolean {
  return (
    host.platform === 'darwin' ||
    (host.platform === 'web' &&
      /Mac|iPhone|iPad|iPod/i.test(navigator.platform))
  );
}

/**
 * One shell's screen. The shell runs in the desktop app's main process, or on a cloud machine through the host, and
 * outlives this view: on mount it replays what the shell
 * printed so far, then follows its output. Hidden tabs stay mounted so their scrollback and selection survive.
 */
export function TerminalView({
  id,
  active,
  focused,
}: {
  id: string;
  active: boolean;
  /** It has the keyboard too: with the thread area split, a terminal in another pane doesn't. */
  focused: boolean;
}): ReactElement {
  const frame = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const activeRef = useRef(active);
  const renderingRef = useRef<ReturnType<
    typeof installTerminalRendering
  > | null>(null);

  const {openFile} = useArtifacts();
  const openFileRef = useRef(openFile);
  useLayoutEffect(() => {
    openFileRef.current = openFile;
  });

  const [searchAddon, setSearchAddon] = useState<SearchAddon | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchFocusTick, setSearchFocusTick] = useState(0);

  useEffect(() => {
    const el = host.current;
    const surface = frame.current;
    // The host's shells are on cloud machines; the rest are this computer's, which only the desktop app has.
    const api = terminals(
      id.startsWith(HOST_TERMINAL_PREFIX) ? 'cloud' : 'local',
    );

    if (!el || !surface || !api) return;
    const mac = isMacPlatform();
    const t = new Terminal(terminalOptions());

    const fit = new FitAddon();
    t.loadAddon(fit);

    // Unicode 11 width tables keep modern emojis and wide symbols aligned in prompts and CLI output.
    const unicode11 = new Unicode11Addon();
    t.loadAddon(unicode11);
    t.unicode.activeVersion = '11';

    const webLinks = new WebLinksAddon((event, uri) => {
      openTerminalUrl(event, uri, mac);
    });

    t.loadAddon(webLinks);

    const search = new SearchAddon();
    t.loadAddon(search);
    setSearchAddon(search);

    t.open(el);
    const rendering = installTerminalRendering(t, surface);
    rendering.setSuspended(!activeRef.current);
    renderingRef.current = rendering;
    const offInteraction = installTerminalInteraction(t, el);

    const fileLinkDisposable = t.registerLinkProvider(
      createFileLinkProvider(t, mac, (path, line) =>
        openFileRef.current?.(path, undefined, line),
      ),
    );

    const oscHandlers = registerTerminalOscHandlers(t, id);

    term.current = t;
    let disposed = false;

    // Nothing is written until the screen has its real size: output is laid out for the width the shell was told,
    // and replaying it at xterm's default 80 columns wraps it differently. zsh's missing-newline mark (an inverted
    // `%` padded with spaces to the full width) would then wrap onto a line of its own.
    //
    // Output is followed before the snapshot is asked for, so nothing printed in between is lost. What arrives early
    // is held until both the snapshot and the size are in, and only what came after the snapshot is written.
    let snapshot: TerminalSnapshot | null | undefined;
    let fitted = false;
    let live = false;
    const early: {data: string; end: number}[] = [];

    const flush = () => {
      if (live || !fitted || snapshot === undefined) return;
      live = true;

      if (snapshot) {
        t.write(snapshot.data);
        for (const e of early) if (e.end > snapshot.end) t.write(e.data);
      }

      early.length = 0;
    };

    const resize = () => {
      // A hidden tab has no size, and a screen not yet laid out can't measure its characters; it fits once it can.
      if (
        disposed ||
        !el.clientWidth ||
        !el.clientHeight ||
        !fit.proposeDimensions()
      )
        return;
      fit.fit();
      fitted = true;
      // The first size starts the shell, so it draws its first prompt at the width it's shown at.
      void api.terminalResize(id, t.cols, t.rows).catch(() => undefined);

      flush();
    };

    const applyLook = () => {
      if (disposed) return;
      const next = terminalOptions();
      const metricsChanged =
        t.options.fontFamily !== next.fontFamily ||
        t.options.fontSize !== next.fontSize ||
        t.options.fontWeight !== next.fontWeight ||
        t.options.fontWeightBold !== next.fontWeightBold ||
        t.options.lineHeight !== next.lineHeight;

      t.options = next;
      rendering.update();

      if (metricsChanged) {
        rendering.refresh();
        resize();
      }
    };

    const offAccessibility = subscribeAccessibility(applyLook);
    const offTheme = subscribeTheme(applyLook);
    const offSettings = subscribeTerminalSettings(applyLook);

    const offData = api.onTerminalData(e => {
      if (e.id !== id) return;

      if (!live) {
        early.push(e);

        return;
      }

      t.write(e.data);
    });

    const offExit = api.onTerminalExit(e => {
      if (e.id === id)
        t.write(
          `\r\n\x1b[2m[Process exited with code ${e.exitCode}]\x1b[0m\r\n`,
        );
    });

    void api.terminalSnapshot(id).then(s => {
      if (disposed) return;
      snapshot = s;
      resize();
      flush();
    });

    // Terminal-local shortcuts:
    // - ⌘K (Ctrl+Shift+K): clear screen and scrollback
    // - ⌘F (Ctrl+Shift+F): open in-terminal search bar
    // - ⌘Up / ⌘Down (Ctrl+Shift+Up/Down): jump between OSC 133 shell prompts
    // - Escape (outside full-screen TUIs): blur the terminal so app shortcuts like ⌘K take over
    t.attachCustomKeyEventHandler(e => {
      // matchesShortcut rather than isShortcut: the terminal takes macOS keys or not from the host it runs on
      // (isMacPlatform above), as the shell does, not from the machine showing the page.
      const env = {mac};

      if (!e.isComposing && e.keyCode !== 229) {
        const customBinding = matchTerminalKeyBinding(
          getTerminalSettings().keyBindings,
          e,
          mac,
          Boolean(local()),
        );

        if (customBinding) {
          const payload = encodeTerminalKeyBinding(customBinding);

          if (payload !== null) {
            if (e.type === 'keydown') {
              e.preventDefault();
              e.stopPropagation();

              if (payload) {
                void api.terminalWrite(id, payload).catch(() => undefined);
              }
            }

            return false;
          }
        }
      }

      if (
        matchesShortcut('terminal-blur', e, env) &&
        t.buffer.active.type === 'normal'
      ) {
        if (e.type === 'keydown') {
          e.preventDefault();
          t.blur();
        }

        return false;
      }

      if (matchesShortcut('terminal-clear', e, env)) {
        if (e.type === 'keydown') {
          e.preventDefault();
          t.clear();
          void api.terminalClear(id).catch(() => undefined);
        }

        return false;
      }

      if (matchesShortcut('terminal-search', e, env)) {
        if (e.type === 'keydown') {
          e.preventDefault();
          setSearchOpen(true);
          setSearchFocusTick(n => n + 1);
        }

        return false;
      }

      let step: -1 | 0 | 1 = 0;
      if (matchesShortcut('terminal-prev-prompt', e, env)) step = -1;
      else if (matchesShortcut('terminal-next-prompt', e, env)) step = 1;

      if (step) {
        if (e.type === 'keydown') {
          const jumped = oscHandlers.jump(step);

          if (jumped) {
            e.preventDefault();

            return false;
          }
        }
      }

      return true;
    });

    const input = t.onData(
      data => void api.terminalWrite(id, data).catch(() => undefined),
    );

    const observer = new ResizeObserver(resize);
    observer.observe(el);

    return () => {
      disposed = true;
      offInteraction();
      renderingRef.current = null;
      rendering.dispose();
      observer.disconnect();
      offAccessibility();
      offTheme();
      offSettings();
      offData();
      offExit();
      input.dispose();
      fileLinkDisposable.dispose();
      oscHandlers.dispose();
      setSearchAddon(null);
      t.dispose();
      term.current = null;
    };
  }, [id]);

  useEffect(() => {
    activeRef.current = active;
    renderingRef.current?.setSuspended(!active);
  }, [active]);

  useEffect(() => {
    if (focused && !hasFocusProtectedOverlay()) term.current?.focus();
  }, [focused]);

  // Keep padding outside the host. The fit add-on uses the full size of the host.
  return (
    <div
      ref={frame}
      className={cn('absolute inset-0 bg-code-bg', !active && 'hidden')}
    >
      <div
        ref={host}
        className="size-full overflow-hidden data-hide-pointer:cursor-none data-hide-pointer:**:cursor-none!"
      />
      <TerminalSearchBar
        addon={searchAddon}
        open={searchOpen}
        focusTick={searchFocusTick}
        onClose={() => {
          setSearchOpen(false);
          term.current?.focus();
        }}
      />
    </div>
  );
}
