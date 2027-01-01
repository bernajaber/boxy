import {
  FEATURE_FLAGS,
  FeatureFlagId,
  type FeatureFlags,
} from '@n8n-werk/protocol';
import {useCallback, useSyncExternalStore} from 'react';

import {host} from '@/lib/host';

export {FEATURE_FLAGS, type FeatureFlagId};

/**
 * Which features still being built are on, as the host resolves them (in `@n8n-werk/protocol`'s registry). The host
 * keeps them, so it refuses what's off rather than the window only hiding it; defaults follow `HOST_FLAG_DEFAULTS`
 * (with `cloud` off by default in both dev and release builds). Every window shares one copy, read once and kept
 * current as settings change.
 */
let flags: FeatureFlags | null = null;
const listeners = new Set<() => void>();
let stop: (() => void) | undefined;

function apply(next: FeatureFlags | undefined) {
  if (!next) return;
  if (flags && FeatureFlagId.options.every(id => flags![id] === next[id]))
    return;
  flags = next;
  listeners.forEach(l => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);

  // Reading starts with the first component that asks, after the host (or a preview's mock) is in place.
  if (!stop) {
    stop = host.onSettingsChanged(s => apply(s.featureFlags));
    void host.getSettings().then(s => apply(s.featureFlags));
  }

  return () => {
    listeners.delete(listener);

    if (!listeners.size) {
      stop?.();
      stop = undefined;
    }
  };
}

/** Before the host has answered, every flag reads off: something still being built never flashes into view. */
const snapshot = () => flags;

function setFlag(id: FeatureFlagId, on: boolean) {
  // Shown at once; the host's settings event confirms it.
  if (flags) apply({...flags, [id]: on});

  void host
    .updateSettings({featureFlags: {[id]: on}})
    .then(s => apply(s.featureFlags));
}

/** Which flags are on, and a way to change one. */
export function useFeatureFlags() {
  const current = useSyncExternalStore(subscribe, snapshot);
  const enabled = useCallback(
    (id: FeatureFlagId) => current?.[id] ?? false,
    [current],
  );

  return {enabled, set: setFlag};
}

export function useFeatureFlag(id: FeatureFlagId): boolean {
  return useFeatureFlags().enabled(id);
}
