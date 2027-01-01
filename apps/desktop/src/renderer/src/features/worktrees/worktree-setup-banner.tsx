import type {ActiveSetupHook} from '@n8n-werk/protocol/host-api/scripts';
import {Loader2Icon} from 'lucide-react';
import {useCallback, useEffect, useRef, useState} from 'react';

import {Button} from '@/components/ui/button';
import {local as localApi} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';

const hookKey = (h: Pick<ActiveSetupHook, 'worktreeId' | 'hookId'>) =>
  `${h.worktreeId}::${h.hookId}`;

/**
 * Shows live progress and a per-worktree Cancel button while a `worktree:create` setup hook is running.
 * Renders nothing (including no outer dock chrome) when no setup hook is active for the current scope.
 */
export function WorktreeSetupBanner({
  workspaceId,
  worktreeId,
  local,
  className,
}: {
  workspaceId: string;
  worktreeId: string | null;
  local: boolean;
  className?: string;
}) {
  const scopeKey = `${workspaceId}:${worktreeId ?? ''}`;
  const [state, setState] = useState<{
    key: string;
    hooks: ActiveSetupHook[];
  }>({key: scopeKey, hooks: []});

  const [cancelling, setCancelling] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const seqRef = useRef(0);

  const load = useCallback(async () => {
    const api = localApi();
    if (!local || !api) return;

    const seq = ++seqRef.current;

    try {
      const view = await api.listScripts({
        workspaceId,
        worktreeId,
        placement: 'local',
      });

      if (seq !== seqRef.current) return;
      const all = view.activeSetupHooks ?? [];
      const matching = worktreeId
        ? all.filter(h => h.worktreeId === worktreeId)
        : all;

      setState({key: scopeKey, hooks: matching});

      if (matching.length === 0) {
        setCancelling({});
        setErrors({});
      }
    } catch {
      if (seq === seqRef.current) setState({key: scopeKey, hooks: []});
    }
  }, [local, workspaceId, worktreeId, scopeKey]);

  useEffect(() => {
    const api = localApi();
    if (!local || !api) return undefined;

    let disposed = false;

    const refresh = () => {
      if (!disposed) void load();
    };

    const timer = setTimeout(refresh, 0);
    const unsub = api.onScriptsChanged(payload => {
      if (payload.workspaceId === workspaceId) refresh();
    });

    return () => {
      disposed = true;
      clearTimeout(timer);
      unsub();
    };
  }, [local, workspaceId, load]);

  const activeHooks = local && state.key === scopeKey ? state.hooks : [];
  if (activeHooks.length === 0) return null;

  const cancelOne = async (hook: ActiveSetupHook) => {
    const api = localApi();
    const key = hookKey(hook);
    if (!api || cancelling[key]) return;

    setCancelling(prev => ({...prev, [key]: true}));
    setErrors(prev => {
      const next = {...prev};
      delete next[key];

      return next;
    });

    try {
      await api.stopScript(
        {workspaceId, worktreeId: hook.worktreeId, placement: 'local'},
        {id: hook.hookId, kind: 'hook'},
      );
    } catch (err) {
      setErrors(prev => ({...prev, [key]: ipcErrorMessage(err)}));
      setCancelling(prev => ({...prev, [key]: false}));
    } finally {
      void load();
    }
  };

  return (
    <div className={className}>
      <div className="space-y-1.5">
        {activeHooks.map(hook => {
          const key = hookKey(hook);
          const busy = Boolean(cancelling[key]);
          const err = errors[key];

          return (
            <div
              key={key}
              role="status"
              aria-live="polite"
              className="space-y-1 rounded-xl border border-hairline-soft bg-surface px-3.5 py-2.5 text-ink"
            >
              <div className="flex items-center gap-3">
                <Loader2Icon className="size-4 shrink-0 animate-spin text-muted-soft" />
                <div className="min-w-0 flex-1">
                  <p className="type-caption font-medium text-ink">
                    {hook.worktreeName
                      ? `Setting up ${hook.worktreeName}…`
                      : 'Setting up worktree…'}
                  </p>
                  <p className="type-micro truncate font-mono text-muted-soft">
                    {hook.lastLine ?? hook.command}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  aria-label={
                    hook.worktreeName
                      ? `Cancel setup for ${hook.worktreeName}`
                      : 'Cancel worktree setup'
                  }
                  onClick={() => void cancelOne(hook)}
                >
                  {busy ? 'Cancelling…' : 'Cancel'}
                </Button>
              </div>
              {err && <p className="type-micro text-error-ink">{err}</p>}
            </div>
          );
        })}
      </div>
    </div>
  );
}
