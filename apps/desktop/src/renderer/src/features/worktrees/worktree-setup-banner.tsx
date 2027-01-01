import type {ActiveSetupHook} from '@n8n-werk/protocol/host-api/scripts';
import {Loader2Icon} from 'lucide-react';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';

import {Button} from '@/components/ui/button';
import {local as localApi} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';

interface WorktreeSetupGroup {
  worktreeId: string;
  worktreeName?: string;
  hooks: ActiveSetupHook[];
}

/**
 * Shows live progress and a per-worktree Cancel button while `worktree:create` setup hooks are running.
 * Cancelling a worktree stops every active `worktree:create` hook for that worktree while leaving other worktrees
 * untouched, and keeps the Cancelling state until all of that worktree's setup processes have exited.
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

      const activeWorktreeIds = new Set(matching.map(h => h.worktreeId));
      setCancelling(prev => {
        const next: Record<string, boolean> = {};

        for (const [id, val] of Object.entries(prev)) {
          if (activeWorktreeIds.has(id)) next[id] = val;
        }

        return next;
      });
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

  const groups = useMemo<WorktreeSetupGroup[]>(() => {
    const activeHooks = local && state.key === scopeKey ? state.hooks : [];
    const byWorktree = new Map<string, WorktreeSetupGroup>();

    for (const hook of activeHooks) {
      const existing = byWorktree.get(hook.worktreeId);

      if (existing) {
        existing.hooks.push(hook);
      } else {
        byWorktree.set(hook.worktreeId, {
          worktreeId: hook.worktreeId,
          worktreeName: hook.worktreeName,
          hooks: [hook],
        });
      }
    }

    return [...byWorktree.values()];
  }, [local, state.key, state.hooks, scopeKey]);

  if (groups.length === 0) return null;

  const cancelWorktree = async (group: WorktreeSetupGroup) => {
    const api = localApi();
    const id = group.worktreeId;
    if (!api || cancelling[id]) return;

    setCancelling(prev => ({...prev, [id]: true}));
    setErrors(prev => {
      const next = {...prev};
      delete next[id];

      return next;
    });

    try {
      await Promise.all(
        group.hooks.map(hook =>
          api.stopScript(
            {workspaceId, worktreeId: id, placement: 'local'},
            {id: hook.hookId, kind: 'hook'},
          ),
        ),
      );
    } catch (err) {
      setErrors(prev => ({...prev, [id]: ipcErrorMessage(err)}));
      setCancelling(prev => ({...prev, [id]: false}));
    } finally {
      void load();
    }
  };

  return (
    <div className={className}>
      <div className="space-y-1.5">
        {groups.map(group => {
          const busy = Boolean(cancelling[group.worktreeId]);
          const err = errors[group.worktreeId];
          const primary = group.hooks[0]!;
          const extra =
            group.hooks.length > 1 ? ` (+${group.hooks.length - 1} more)` : '';

          return (
            <div
              key={group.worktreeId}
              role="status"
              aria-live="polite"
              className="space-y-1 rounded-xl border border-hairline-soft bg-surface px-3.5 py-2.5 text-ink"
            >
              <div className="flex items-center gap-3">
                <Loader2Icon className="size-4 shrink-0 animate-spin text-muted-soft" />
                <div className="min-w-0 flex-1">
                  <p className="type-caption font-medium text-ink">
                    {group.worktreeName
                      ? `Setting up ${group.worktreeName}…`
                      : 'Setting up worktree…'}
                  </p>
                  <p className="type-micro truncate font-mono text-muted-soft">
                    {(primary.lastLine ?? primary.command) + extra}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  aria-label={
                    group.worktreeName
                      ? `Cancel setup for ${group.worktreeName}`
                      : 'Cancel worktree setup'
                  }
                  onClick={() => void cancelWorktree(group)}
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
