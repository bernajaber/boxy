import type {ClaudeCliUpdateStatus} from '@n8n-werk/protocol/host-api/types';
import {useSyncExternalStore} from 'react';

import {host} from '@/lib/host';

export interface ClaudeCliUpdateStoreState {
  status: ClaudeCliUpdateStatus | null;
  updating: boolean;
}

let state: ClaudeCliUpdateStoreState = {
  status: null,
  updating: false,
};

let inFlightUpdate: Promise<ClaudeCliUpdateStatus> | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function setState(patch: Partial<ClaudeCliUpdateStoreState>): void {
  state = {...state, ...patch};
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): ClaudeCliUpdateStoreState {
  return state;
}

/** React hook sharing Claude CLI version and update state between Settings and the update notice. */
export function useClaudeCliUpdateState(): ClaudeCliUpdateStoreState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Refreshes installed vs latest Claude CLI version from the host. */
export async function refreshClaudeCliStatus(): Promise<ClaudeCliUpdateStatus | null> {
  try {
    const status = await host.claudeCliVersion();
    setState({status});

    return status;
  } catch {
    return state.status;
  }
}

/**
 * Runs a single serialized Claude CLI update so concurrent clicks from Settings
 * and the update notice share one in-flight operation and keep both surfaces in sync.
 */
export function runClaudeCliUpdate(
  credentialId?: string,
): Promise<ClaudeCliUpdateStatus> {
  if (inFlightUpdate) return inFlightUpdate;

  setState({updating: true});

  const promise = host
    .updateClaudeCli(credentialId)
    .then(next => {
      setState({status: next, updating: false});

      return next;
    })
    .catch((err: unknown) => {
      setState({updating: false});
      throw err;
    })
    .finally(() => {
      inFlightUpdate = null;
    });

  inFlightUpdate = promise;

  return promise;
}
