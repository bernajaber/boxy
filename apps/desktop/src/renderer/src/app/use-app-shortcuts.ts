import type {LocalApi} from '@n8n-werk/protocol/host-api/ipc';
import {useEffect, useRef, useState} from 'react';

import {THREADS_PAGE} from '@/features/command-palette/app-commands';
import type {PaletteHandle} from '@/features/command-palette/command-palette';
import {useLatest} from '@/lib/hooks';
import {IS_MAC} from '@/lib/platform';
import {type ShortcutId, isShortcut} from '@/lib/shortcuts';
import {
  captureWindowShortcut,
  isShortcutsCaptureActive,
} from '@/lib/shortcuts-capture';
import {getTerminalSettings} from '@/lib/terminal-settings';

import {tabSwitch} from '../../../shared/shortcuts';
import {matchTerminalKeyBinding} from '../../../shared/terminal-keys';
import {type PanelShortcut, panelShortcut} from './panel-shortcut';

interface Options {
  local: LocalApi | undefined;
  /** Whether a project's files are at hand for quick open; it closes when they aren't. */
  canQuickOpen: boolean;
  /** Ctrl+`: between the conversation and a terminal. */
  onToggleTerminal(): void;
  /** Cmd+W: closes the tab in front, or with the chat in front goes to a new thread. */
  onCloseKey(): void;
  /** The right panel's keys (panel-shortcut.ts); false when there's no panel to act on, so the key goes on. */
  onPanelKey(action: PanelShortcut): boolean;
  /** Cmd+N: a new thread where the open one is. */
  onNewKey(): void;
  /** Cmd+Shift+N (Alt+Shift+N on web): a new sub-thread under the open thread. */
  onNewSubThreadKey(): void;
  /** Cmd+Shift+A: archive the open thread. */
  onArchiveThreadKey(): void;
  /** Cmd+T: the new-artefact tab. */
  onNewTabKey(): void;
  /** Cmd+D (right) and Cmd+Shift+D (bottom): splits the focused pane with the new-artefact page. */
  onSplitKey(edge: 'right' | 'bottom'): void;
  /** Cmd+,: Settings. */
  onSettingsKey(): void;
  /** Ctrl+Tab / Ctrl+Shift+Tab and Cmd+Shift+[ / ]: the next or previous tab of the strip. */
  onCycleTab(step: 1 | -1): void;
  /** Cmd+J (Ctrl+Alt+J elsewhere): the next thread that needs the user. */
  onNextNeedy(): void;
  /** Cmd+1 to Cmd+9: that 1-based workspace in the rail. */
  onPickWorkspace(index: number): void;
}

/** Listens on the window in the capture phase, so a focused terminal doesn't take the key first. */
function useCaptureKey(onKey: (e: KeyboardEvent) => void, enabled = true) {
  const latest = useLatest(onKey);

  useEffect(() => {
    if (!enabled) return;

    const listener = (e: KeyboardEvent) => {
      if (isShortcutsCaptureActive()) return;

      if (
        (e.target as Element | null)?.closest?.('.xterm') &&
        matchTerminalKeyBinding(getTerminalSettings().keyBindings, e, IS_MAC)
      ) {
        return;
      }

      latest.current(e);
    };

    window.addEventListener('keydown', listener, true);

    return () => window.removeEventListener('keydown', listener, true);
  }, [enabled, latest]);
}

/** The app's window-wide keys, and the palette and quick open they toggle. */
export function useAppShortcuts({
  local,
  canQuickOpen,
  onToggleTerminal,
  onCloseKey,
  onPanelKey,
  onNewKey,
  onNewSubThreadKey,
  onArchiveThreadKey,
  onNewTabKey,
  onSplitKey,
  onSettingsKey,
  onCycleTab,
  onNextNeedy,
  onPickWorkspace,
}: Options) {
  const palette = useRef<PaletteHandle>(null);
  const [quickOpen, setQuickOpen] = useState(false);
  const closeKey = useLatest(onCloseKey);
  const newKey = useLatest(onNewKey);
  const newTabKey = useLatest(onNewTabKey);
  const settingsKey = useLatest(onSettingsKey);
  const cycleTab = useLatest(onCycleTab);
  const pickWorkspace = useLatest(onPickWorkspace);

  // Ctrl+` flips between the conversation and a terminal, as in most editors. The shell never sees it.
  useCaptureKey(e => {
    if (!isShortcut('toggle-terminal', e)) return;
    e.preventDefault();
    e.stopPropagation();
    onToggleTerminal();
  });

  // Cmd+W closes the tab in front, Cmd+N starts a new thread and Cmd+T opens a new tab. On desktop, main sends these
  // keys so a focused frame or browser tab doesn't swallow them; on the web (where browsers reserve Cmd+W/N/T),
  // Alt+W, Alt+N and Alt+T act as safe equivalents (plus Cmd+W/N/T if the browser/PWA ever lets them through).
  useEffect(
    () =>
      local?.onCloseKey(() => {
        if (captureWindowShortcut('w')) return;
        closeKey.current();
      }),
    [local, closeKey],
  );

  useEffect(
    () =>
      local?.onNewKey(() => {
        if (captureWindowShortcut('n')) return;
        palette.current?.close();
        setQuickOpen(false);
        newKey.current();
      }),
    [local, newKey],
  );

  useEffect(
    () =>
      local?.onNewTabKey(() => {
        if (captureWindowShortcut('t')) return;
        palette.current?.close();
        setQuickOpen(false);
        newTabKey.current();
      }),
    [local, newTabKey],
  );

  // Cmd+, opens Settings, as in most Mac apps. Sent by main on desktop, like Cmd+W/N/T; caught here on the web.
  useEffect(
    () =>
      local?.onSettingsKey(() => {
        if (captureWindowShortcut(',')) return;
        palette.current?.close();
        setQuickOpen(false);
        settingsKey.current();
      }),
    [local, settingsKey],
  );

  useCaptureKey(e => {
    if (!isShortcut('settings', e)) return;
    e.preventDefault();
    e.stopPropagation();
    palette.current?.close();
    setQuickOpen(false);
    settingsKey.current();
  }, !local);

  useCaptureKey(e => {
    if (local) return;
    const webKeys: [ShortcutId, {current: () => void}][] = [
      ['close-tab', closeKey],
      ['new-thread', newKey],
      ['new-tab', newTabKey],
    ];

    const action = webKeys.find(([id]) => isShortcut(id, e))?.[1];
    if (!action) return;
    // In a terminal, Alt+W/N/T may be shell bindings; only take them outside xterm.
    if (e.altKey && (e.target as Element | null)?.closest?.('.xterm')) return;
    e.preventDefault();
    e.stopPropagation();
    action.current();
  }, !local);

  // Ctrl+Tab / Ctrl+Shift+Tab and Cmd+Shift+[ / ] switch tabs; Cmd+1…9 switches workspaces in the rail (Slack /
  // Discord style). Sent by main on desktop so focused preview frames or browser tabs don't swallow them; caught here
  // on the web.
  useEffect(
    () =>
      local?.onTabKey(action => {
        if (isShortcutsCaptureActive()) return;
        palette.current?.close();
        setQuickOpen(false);
        if (action.kind === 'cycle') cycleTab.current(action.step);
        else pickWorkspace.current(action.index);
      }),
    [local, cycleTab, pickWorkspace],
  );

  useCaptureKey(e => {
    const action = tabSwitch(e, {mac: IS_MAC, local: false});
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    palette.current?.close();
    setQuickOpen(false);
    if (action.kind === 'cycle') cycleTab.current(action.step);
    else pickWorkspace.current(action.index);
  }, !local);

  // Cmd+K (Ctrl+K elsewhere) opens the command palette.
  useCaptureKey(e => {
    if (!isShortcut('palette', e)) return;
    // In a terminal, Cmd+K clears the screen (and Ctrl+K kills to end of line).
    if ((e.target as Element | null)?.closest?.('.xterm')) return;
    e.preventDefault();
    e.stopPropagation();
    palette.current?.toggle();
  });

  // Cmd+D (split right) and Cmd+Shift+D (split down), as in iTerm: opens the new-artefact page in a split pane.
  useCaptureKey(e => {
    let edge: 'right' | 'bottom' | null = null;
    if (isShortcut('split-right', e)) edge = 'right';
    else if (isShortcut('split-down', e)) edge = 'bottom';
    if (!edge) return;
    // On non-Mac, Ctrl+D in a terminal sends EOF to the shell.
    if (
      !IS_MAC &&
      edge === 'right' &&
      (e.target as Element | null)?.closest?.('.xterm')
    )
      return;
    e.preventDefault();
    e.stopPropagation();
    onSplitKey(edge);
  });

  // Cmd+E (Ctrl+E elsewhere) opens the palette on every thread, to switch by typing part of a title or place.
  useCaptureKey(e => {
    if (!isShortcut('switch-thread', e)) return;
    // A terminal's Ctrl+E is the shell's (end of line).
    if (!IS_MAC && (e.target as Element | null)?.closest?.('.xterm')) return;
    e.preventDefault();
    e.stopPropagation();
    setQuickOpen(false);
    palette.current?.toggle(THREADS_PAGE);
  });

  // Cmd+Shift+N (Ctrl+Shift+N elsewhere, Alt+Shift+N on web) starts a sub-thread under the open thread.
  useCaptureKey(e => {
    if (!isShortcut('new-sub-thread', e)) return;
    if (!local && e.altKey && (e.target as Element | null)?.closest?.('.xterm'))
      return;
    e.preventDefault();
    e.stopPropagation();
    palette.current?.close();
    setQuickOpen(false);
    onNewSubThreadKey();
  });

  // Cmd+Shift+A (Ctrl+Shift+A elsewhere) archives the open thread (with an Undo toast).
  useCaptureKey(e => {
    if (!isShortcut('archive-thread', e)) return;
    e.preventDefault();
    e.stopPropagation();
    palette.current?.close();
    setQuickOpen(false);
    onArchiveThreadKey();
  });

  // Cmd+J (Ctrl+Alt+J elsewhere) goes to the next thread that needs the user.
  useCaptureKey(e => {
    if (!isShortcut('next-needy', e)) return;
    e.preventDefault();
    e.stopPropagation();
    palette.current?.close();
    setQuickOpen(false);
    onNextNeedy();
  });

  // The right panel's keys. Capture phase, like Cmd+K, so a focused control doesn't take them.
  useCaptureKey(e => {
    const action = panelShortcut(e, IS_MAC);
    if (!action || !onPanelKey(action)) return;
    e.preventDefault();
    e.stopPropagation();
  });

  // Cmd+P (Ctrl+P elsewhere) opens a file by name, only where the project's files are.
  useCaptureKey(e => {
    if (!isShortcut('quick-open', e)) return;
    // A terminal's Ctrl+P is the shell's.
    if ((e.target as Element | null)?.closest?.('.xterm')) return;
    e.preventDefault();
    e.stopPropagation();
    palette.current?.close();
    setQuickOpen(open => !open);
  }, canQuickOpen);

  return {
    palette,
    quickOpen: canQuickOpen && quickOpen,
    setQuickOpen,
  };
}
