import type {ConflictState} from '@n8n-werk/protocol/host-api/types';
import {useCallback, useEffect, useRef, useState, useLayoutEffect} from 'react';

import {host} from '@/lib/host';
import {type Place, placeKey} from '@/lib/places';

/** Electron prefixes errors thrown in main; the message after it is the one meant for the user. */
const cleanError = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).replace(
    /^Error invoking remote method '[^']+': (Error: )?/,
    '',
  );

export interface ConflictsApi {
  state: ConflictState | null;
  /** Conflicted files across the place's checkouts. */
  count: number;
  /** A merge or rebase is waiting to be finished, or files conflict. */
  active: boolean;
  busy: boolean;
  error: string | null;
  reload: () => Promise<void>;
  /**
   * Runs a change in main that answers with the new state; its error is kept to show. False when it failed, or when
   * another place is open by then.
   */
  act: (fn: (place: Place) => Promise<ConflictState>) => Promise<boolean>;
}

/**
 * The conflicts in the checkout a place works in. Read when the place changes, when `signal` does (e.g. a turn
 * finished, a branch action ran), and when the window comes back into focus, since git may have run outside the app.
 */
export function useConflicts(
  place: Place | null,
  signal: unknown,
): ConflictsApi {
  const [state, setState] = useState<ConflictState | null>(null);
  const key = place ? placeKey(place.projectId, place.worktreeId) : null;
  // Busy and failed are each place's own: a change may still be under way in one while another is open.
  const [busyKeys, setBusyKeys] = useState<string[]>([]);
  const [errors, setErrors] = useState<
    Record<string, {signal: unknown; message: string | null}>
  >({});

  const last = key ? errors[key] : undefined;
  const error = last?.signal === signal ? (last?.message ?? null) : null;

  const latest = useRef(0);
  const placeRef = useRef(place);
  useLayoutEffect(() => {
    placeRef.current = place;
  });

  const reload = useCallback(async () => {
    const p = placeRef.current;
    const id = ++latest.current;

    if (!p) {
      setState(null);

      return;
    }

    const next = await host.getConflicts(p).catch(() => null);
    // Only the newest read lands, or an old answer overwrites a new one.
    if (id === latest.current) setState(next);
  }, []);

  // The place's key and `signal` are what say to read again.
  useEffect(() => {
    void reload();
  }, [key, signal, reload]);

  useEffect(() => {
    const onFocus = () => void reload();
    window.addEventListener('focus', onFocus);

    return () => window.removeEventListener('focus', onFocus);
  }, [reload]);

  const act = useCallback(
    async (fn: (place: Place) => Promise<ConflictState>) => {
      const p = placeRef.current;
      if (!p) return false;
      const opKey = placeKey(p.projectId, p.worktreeId);
      const setError = (message: string | null) =>
        setErrors(prev => ({...prev, [opKey]: {signal, message}}));

      setBusyKeys(keys => [...keys, opKey]);
      setError(null);

      try {
        const next = await fn(p);
        const shown = placeRef.current;

        // Another place opened meanwhile: its own conflicts stand.
        if (!shown || placeKey(shown.projectId, shown.worktreeId) !== opKey)
          return false;

        ++latest.current;
        setState(next);

        return true;
      } catch (err) {
        setError(cleanError(err));
        await reload();

        return false;
      } finally {
        setBusyKeys(keys => keys.filter(k => k !== opKey));
      }
    },
    [signal, reload],
  );

  const count = state?.checkouts.reduce((n, c) => n + c.files.length, 0) ?? 0;

  return {
    state,
    count,
    active: (state?.checkouts.length ?? 0) > 0,
    busy: key !== null && busyKeys.includes(key),
    error,
    reload,
    act,
  };
}
