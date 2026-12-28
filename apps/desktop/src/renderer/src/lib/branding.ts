import {useSyncExternalStore} from 'react';

/**
 * Which brand the sidebar shows, a dev-build-only switch for screenshots and demos:
 * `default` is Boxy, `share` is the old Roku bunny. Release builds always show `default`.
 */
export type Branding = 'default' | 'share';

const STORAGE_KEY = 'rokura:dev-branding';
const listeners = new Set<() => void>();

function read(): Branding {
  if (!import.meta.env.DEV) return 'default';

  try {
    return localStorage.getItem(STORAGE_KEY) === 'share' ? 'share' : 'default';
  } catch {
    return 'default';
  }
}

let branding: Branding = read();

function getBranding(): Branding {
  return branding;
}

export function setBranding(next: Branding): void {
  if (!import.meta.env.DEV) return;

  branding = next;

  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Keep the choice for this session when storage is unavailable.
  }

  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

export function useBranding(): Branding {
  return useSyncExternalStore(subscribe, getBranding);
}
