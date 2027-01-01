import type {
  Workspace,
  ProjectLinearView,
  ThreadSummary,
  WorkspaceGroup,
} from '@n8n-werk/protocol/host-api/types';
import {useEffect, useRef, useState} from 'react';

import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';

export interface LinearView extends Partial<ProjectLinearView> {
  checking: boolean;
  error?: string;
  refresh: () => void;
  reload: () => void;
}

/** Overview and Linear share one subscription, including changes initiated by chat. */
export function useProjectLinear(
  project: Workspace,
  group: WorkspaceGroup,
  threads: ThreadSummary[],
): LinearView {
  const workspaceId = project.id,
    groupId = group.id;

  const key = JSON.stringify([
    workspaceId,
    groupId,
    group.issueIds,
    group.linearProjectIds,
    group.linearInitiativeIds,
  ]);

  const linked = Boolean(
    group.issueIds.length ||
    group.linearProjectIds.length ||
    group.linearInitiativeIds?.length,
  );

  const local = JSON.stringify([
    group.name,
    group.description,
    project.worktrees.map(w => w.repos.map(r => r.branch)),
    threads
      .filter(t => t.workspaceId === workspaceId && t.issue?.id)
      .map(t => t.issue?.id),
  ]);

  const [state, setState] = useState<{
    key: string;
    data?: ProjectLinearView;
    error?: string;
    checking: boolean;
  }>();

  const [attempt, retry] = useState(0);
  const force = useRef(false);
  const seq = useRef(0);
  useEffect(() => {
    if (!linked) return;
    let active = true;

    async function read(mode?: 'cached' | 'refresh') {
      const id = ++seq.current;

      try {
        const data = await host.projectTicketPlan(workspaceId, groupId, mode);
        if (active && id === seq.current)
          setState({key, data, checking: Boolean(data.refreshing)});
      } catch (err) {
        if (active && id === seq.current)
          setState({key, error: ipcErrorMessage(err), checking: false});
      }
    }

    const off = host.onProjectLinearChanged(change => {
      if (change.workspaceId === workspaceId && change.groupId === groupId)
        void read('cached');
    });

    // A reconnection or account change must also refresh a page that stayed open.
    let connectionTimer: ReturnType<typeof setTimeout> | undefined;
    const offMcp = host.onMcpChanged(() => {
      clearTimeout(connectionTimer);
      connectionTimer = setTimeout(() => void read(), 350);
    });

    const timer = setTimeout(() => {
      const mode = force.current ? 'refresh' : undefined;
      force.current = false;
      void read(mode);
    }, 0);

    return () => {
      active = false;
      off();
      offMcp();
      clearTimeout(connectionTimer);
      clearTimeout(timer);
    };
  }, [key, linked, workspaceId, groupId, local, attempt]);

  const current = state?.key === key && linked ? state : undefined;

  function reload() {
    retry(n => n + 1);
  }

  function refresh() {
    force.current = true;
    setState(prev => ({...prev, key, checking: true}));
    reload();
  }

  return {
    ...current?.data,
    checking: linked && (current?.checking ?? true),
    error: current?.error,
    refresh,
    reload,
  };
}
