import type {
  AppSettings,
  ProviderSummary,
} from '@n8n-werk/protocol/host-api/types';
import {useEffect, useState} from 'react';

import {followCatalog} from '@/lib/catalog';
import {host} from '@/lib/host';

// Kept across mounts so pages using these hooks render their rows on the first frame instead of jumping once IPC returns.
let cachedSettings: AppSettings | null = null;
let cachedProviders: ProviderSummary[] = [];

/** The app's settings, kept current as any client or the agent changes them. */
export function useSettings(): AppSettings | null {
  const [settings, setSettings] = useState<AppSettings | null>(cachedSettings);
  useEffect(() => {
    const apply = (next: AppSettings) => {
      cachedSettings = next;
      setSettings(next);
    };

    void host.getSettings().then(apply);

    return host.onSettingsChanged(apply);
  }, []);

  return settings;
}

/** The providers n8n Werk can save a key for. */
export function useProviders(): ProviderSummary[] {
  const [providers, setProviders] =
    useState<ProviderSummary[]>(cachedProviders);

  useEffect(
    () =>
      followCatalog(() => {
        void host.getProviders().then(next => {
          cachedProviders = next;
          setProviders(next);
        });
      }),
    [],
  );

  return providers;
}
