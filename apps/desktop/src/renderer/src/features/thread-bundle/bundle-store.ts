import type {ThreadImportPreview} from '@n8n-werk/protocol/host-api/thread-bundle';
import {useSyncExternalStore} from 'react';

import {host, local} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';

/** Which export or import dialog is open. Kept outside React so a sidebar row and the palette can open them. */
interface BundleState {
  /** The thread being saved as a problem report. */
  exporting: {threadId: string} | null;
  /** A validated bundle, waiting for the user to choose a project. */
  importing: ThreadImportPreview | null;
}

let state: BundleState = {exporting: null, importing: null};
const listeners = new Set<() => void>();

function set(patch: Partial<BundleState>): void {
  state = {...state, ...patch};
  for (const l of listeners) l();
}

export function useBundleState(): BundleState {
  return useSyncExternalStore(
    l => {
      listeners.add(l);

      return () => listeners.delete(l);
    },
    () => state,
  );
}

/** Exporting writes a file, so it needs a host on this computer; the web client hides it. */
export const canExport = (): boolean => local() !== undefined;

export function openExport(threadId: string): void {
  set({exporting: {threadId}});
}

export function closeExport(): void {
  set({exporting: null});
}

let opening = false;
let linkWaiting = false;

/** Subscribe before checking for a cold launch. Never replace a preview while the user is confirming it. */
export function listenForImports(): (() => void) | undefined {
  const api = local();
  if (!api) return;

  const check = () => void openImport('devhub');

  const unsubscribe = api.onThreadImportRequested(check);
  check();

  return unsubscribe;
}

export async function openImport(source?: 'devhub'): Promise<void> {
  const api = local();
  if (!api) return;

  if (opening || state.importing) {
    if (source === 'devhub') linkWaiting = true;

    return;
  }

  opening = true;
  linkWaiting = false;

  try {
    const preview = await api.openThreadImport(source);
    if (preview) set({importing: preview});
  } catch (err) {
    const message = ipcErrorMessage(err);
    notify(
      source === 'devhub'
        ? `${message} Go back to the original DevHub page and click Open in Boxy again.`
        : `Couldn't open that file: ${message}`,
      'error',
    );
  } finally {
    opening = false;
    if (linkWaiting && !state.importing) void openImport('devhub');
  }
}

/** Closes the import dialog, letting the host drop the file it read unless it was imported. */
export function closeImport(imported = false): void {
  const token = state.importing?.token;
  set({importing: null});
  if (token && !imported) void host.discardThreadImport(token);
  if (linkWaiting) void openImport('devhub');
}
