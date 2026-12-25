import type {ModSettingValue, ModsView} from '@n8n-werk/protocol/host-api/mods';
import {useCallback, useEffect, useState} from 'react';

import {host} from '@/lib/host';

export interface ModsState {
  view: ModsView | null;
  loading: boolean;
  error: string | null;
  selectedId: string | null;
  inspectorOpen: boolean;
  setInspectorOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
  selectMod: (id: string | null, open?: boolean) => void;
  refresh: () => Promise<void>;
  setEnabled: (id: string, enabled: boolean) => Promise<void>;
  /** Re-reads the mod from disk and starts it again; resolves to whether it works now. */
  retry: (id: string) => Promise<boolean>;
  approve: (id: string, enable?: boolean) => Promise<void>;
  setGroup: (id: string, groupId: string) => Promise<void>;
  setSecrets: (id: string, secrets: Record<string, string>) => Promise<void>;
  setSettings: (
    id: string,
    settings: Record<string, ModSettingValue | null>,
  ) => Promise<{ok: true} | {ok: false; error: string}>;
  remove: (id: string) => Promise<void>;
  setPaused: (paused: boolean) => Promise<void>;
  createGroup: (name: string) => Promise<void>;
  setGroupEnabled: (id: string, enabled: boolean) => Promise<void>;
  openFolder: (id?: string) => Promise<void>;
}

export function useMods(active: boolean): ModsState {
  const [view, setView] = useState<ModsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;

    void host
      .modsList()
      .then(next => {
        if (cancelled) return;
        setView(next);
        setError(null);
      })
      .catch(err => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      });

    const off = host.onModsChanged(() => {
      void host
        .modsList()
        .then(next => {
          if (cancelled) return;
          setView(next);
          setError(null);
        })
        .catch(() => {});
    });

    return () => {
      cancelled = true;
      off();
    };
  }, [active]);

  const effectiveSelectedId =
    selectedId && (!view || view.mods.some(m => m.id === selectedId))
      ? selectedId
      : null;

  const effectiveInspectorOpen = Boolean(effectiveSelectedId && inspectorOpen);

  const selectMod = useCallback((id: string | null, open = true) => {
    setSelectedId(id);
    setInspectorOpen(Boolean(id && open));
  }, []);

  const run = useCallback(async (op: () => Promise<ModsView>) => {
    try {
      const next = await op();
      setView(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const retry = useCallback(async (id: string) => {
    try {
      const next = await host.modsRetry(id);
      setView(next);
      setError(null);

      return !next.mods.some(m => m.id === id && m.status === 'error');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));

      return false;
    }
  }, []);

  const loading = active && view === null && error === null;

  return {
    view,
    loading,
    error,
    selectedId: effectiveSelectedId,
    inspectorOpen: effectiveInspectorOpen,
    setInspectorOpen,
    selectMod,
    refresh: () => run(() => host.modsRefresh()),
    setEnabled: (id, enabled) => run(() => host.modsSetEnabled({id, enabled})),
    retry,
    approve: (id, enable = true) => run(() => host.modsApprove(id, enable)),
    setGroup: (id, groupId) => run(() => host.modsSetGroup({id, groupId})),
    setSecrets: (id, secrets) => run(() => host.modsSetSecrets({id, secrets})),
    setSettings: async (id, settings) => {
      try {
        const next = await host.modsSetSettings({id, settings});
        setView(next);
        setError(null);

        return {ok: true as const};
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);

        return {ok: false as const, error: message};
      }
    },
    remove: id => run(() => host.modsRemove(id)),
    setPaused: paused => run(() => host.modsSetPaused(paused)),
    createGroup: name => run(() => host.modsCreateGroup({name})),
    setGroupEnabled: (id, enabled) =>
      run(() => host.modsSetGroupEnabled({id, enabled})),
    openFolder: async id => {
      await host.modsOpenFolder(id);
    },
  };
}
