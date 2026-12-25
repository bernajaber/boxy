import type {IMarker, Terminal} from '@xterm/xterm';
import {useSyncExternalStore} from 'react';

import {getTerminalSettings} from '../../lib/terminal-settings';

/** Max decoded clipboard write size accepted from OSC 52 (256 KB). */
const MAX_OSC52_BYTES = 256 * 1024;

/**
 * Parses an OSC 52 payload (`<selection>;<base64>`). Returns the decoded UTF-8 string for write requests, or `null`
 * for clipboard read queries (`?`) and malformed/oversized payloads.
 */
export function parseOsc52(data: string): string | null {
  const sep = data.indexOf(';');
  if (sep === -1) return null;

  const payload = data.slice(sep + 1);
  if (!payload || payload === '?') return null;

  // Rough upper bound before decoding: base64 expands bytes by 4/3.
  if (payload.length > Math.ceil((MAX_OSC52_BYTES * 4) / 3) + 4) return null;

  try {
    const binary = atob(payload);
    if (binary.length > MAX_OSC52_BYTES) return null;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

    return new TextDecoder('utf-8', {fatal: false}).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Parses an OSC 7 working-directory URI (`file://<host><percent-encoded-path>`) into a clean filesystem path.
 */
export function parseOsc7Cwd(data: string): string | null {
  const trimmed = data.trim();
  if (!trimmed.startsWith('file://')) return null;

  try {
    const url = new URL(trimmed);
    const raw = decodeURIComponent(url.pathname);
    if (!raw) return null;
    const decoded = raw.replace(/^\/([A-Za-z]:[\\/])/, '$1');

    // Strip trailing slash except for root `/` or Windows drive root `C:/`.
    if (/^[A-Za-z]:[\\/]$/.test(decoded)) return decoded;

    return decoded.length > 1 && /[\\/]$/.test(decoded)
      ? decoded.slice(0, -1)
      : decoded;
  } catch {
    return null;
  }
}

/** Formats a full directory path into a short tab hint (its last path segment, or `/` for root). */
export function formatCwdHint(cwd: string): string {
  if (/^[A-Za-z]:[\\/]?$/.test(cwd)) return cwd.slice(0, 2);
  const trimmed = cwd.replace(/[\\/]+$/, '');
  if (!trimmed) return '/';
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));

  return slash === -1 ? trimmed : trimmed.slice(slash + 1) || '/';
}

// --- Reactive store of live OSC 7 working directories keyed by terminalId ---

const cwdListeners = new Set<() => void>();
let cwdSnapshot: ReadonlyMap<string, string> = new Map();

function emitCwds(): void {
  for (const listener of cwdListeners) listener();
}

function setTerminalCwd(terminalId: string, cwd: string): void {
  if (cwdSnapshot.get(terminalId) === cwd) return;
  const next = new Map(cwdSnapshot);
  next.set(terminalId, cwd);
  cwdSnapshot = next;
  emitCwds();
}

function clearTerminalCwd(terminalId: string): void {
  if (!cwdSnapshot.has(terminalId)) return;
  const next = new Map(cwdSnapshot);
  next.delete(terminalId);
  cwdSnapshot = next;
  emitCwds();
}

function subscribeCwds(listener: () => void): () => void {
  cwdListeners.add(listener);

  return () => cwdListeners.delete(listener);
}

function getCwdSnapshot(): ReadonlyMap<string, string> {
  return cwdSnapshot;
}

export function useTerminalCwds(): ReadonlyMap<string, string> {
  return useSyncExternalStore(subscribeCwds, getCwdSnapshot);
}

// --- OSC 133 shell prompt navigation ---

const MAX_PROMPT_MARKERS = 200;

export interface PromptTracker {
  /** Jumps the viewport to the previous (`-1`) or next (`1`) recorded shell prompt. Returns true if jumped. */
  jump: (direction: -1 | 1) => boolean;
  dispose: () => void;
}

/**
 * Listens for OSC 133 (`FinalTerm` / VS Code / Ghostty / iTerm2 shell integration) prompt-start (`A`) markers and
 * enables jumping between prompts with Cmd+Up / Cmd+Down.
 */
export function registerTerminalOscHandlers(
  terminal: Terminal,
  terminalId: string,
): PromptTracker {
  const markers: IMarker[] = [];

  const off52 = terminal.parser.registerOscHandler(52, data => {
    if (!getTerminalSettings().allowOsc52) return true;
    const text = parseOsc52(data);

    if (text !== null && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => undefined);
    }

    return true;
  });

  const off7 = terminal.parser.registerOscHandler(7, data => {
    const cwd = parseOsc7Cwd(data);
    if (cwd) setTerminalCwd(terminalId, cwd);

    return true;
  });

  const off133 = terminal.parser.registerOscHandler(133, data => {
    // `133;A` (or `133;A;...`) marks the start of a shell prompt.
    if (data === 'A' || data.startsWith('A;')) {
      const marker = terminal.registerMarker(0);

      if (marker) {
        markers.push(marker);
        marker.onDispose(() => {
          const idx = markers.indexOf(marker);
          if (idx !== -1) markers.splice(idx, 1);
        });

        while (markers.length > MAX_PROMPT_MARKERS) {
          markers.shift()?.dispose();
        }
      }
    }

    return true;
  });

  return {
    jump(direction) {
      const lines = markers
        .map(m => m.line)
        .filter(line => line >= 0)
        .sort((a, b) => a - b);

      if (lines.length === 0) return false;

      const currentTop = terminal.buffer.active.viewportY;

      if (direction < 0) {
        // Jump to the nearest prompt strictly above the current viewport top.
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i];

          if (line !== undefined && line < currentTop) {
            terminal.scrollToLine(line);

            return true;
          }
        }

        return false;
      }

      // Jump to the nearest prompt strictly below the current viewport top.
      for (const line of lines) {
        if (line > currentTop) {
          terminal.scrollToLine(line);

          return true;
        }
      }

      terminal.scrollToBottom();

      return true;
    },
    dispose() {
      off52.dispose();
      off7.dispose();
      off133.dispose();
      for (const m of markers.splice(0)) m.dispose();
      clearTerminalCwd(terminalId);
    },
  };
}
