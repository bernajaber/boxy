import type {ActiveSetupHook} from '@n8n-werk/protocol/host-api/scripts';
import {Loader2Icon} from 'lucide-react';
import {useCallback, useEffect, useRef, useState} from 'react';

import {Button} from '@/components/ui/button';
import {local as localApi} from '@/lib/host';

/**
 * Shows live progress and a Cancel button while a `worktree:create` setup hook is running for the active worktree
 * (or for a newly created worktree started from a blank draft).
 */
export function WorktreeSetupBanner({
  workspaceId,
  worktreeId,
  local,
}: {
  workspaceId: string;
  worktreeId: string | null;
  local: boolean;
}) {
  const [hooks, setHooks] = useState<ActiveSetupHook[]>([]);
  const [cancelling, setCancelling] = useState(false);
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

      setHooks(matching);
      if (matching.length === 0) setCancelling(false);
    } catch {
      if (seq === seqRef.current) setHooks([]);
    }
  }, [local, workspaceId, worktreeId]);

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

  const activeHooks = local ? hooks : [];
  if (activeHooks.length === 0) return null;

  const primary = activeHooks[0]!;

  const cancel = async () => {
    const api = localApi();
    if (!api || cancelling) return;
    setCancelling(true);

    try {
      await Promise.all(
        activeHooks.map(h =>
          api.stopScript(
            {workspaceId, worktreeId: h.worktreeId, placement: 'local'},
            {id: h.hookId, kind: 'hook'},
          ),
        ),
      );
    } finally {
      void load();
    }
  };

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex items-center gap-3 rounded-xl border border-hairline-soft bg-surface px-3.5 py-2.5 text-ink"
    >
      <Loader2Icon className="size-4 shrink-0 animate-spin text-muted-soft" />
      <div className="min-w-0 flex-1">
        <p className="type-caption font-medium text-ink">
          Setting up worktree…
        </p>
        <p className="type-micro truncate font-mono text-muted-soft">
          {primary.lastLine ?? primary.command}
        </p>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={cancelling}
        onClick={() => void cancel()}
      >
        {cancelling ? 'Cancelling…' : 'Cancel'}
      </Button>
    </div>
  );
}
