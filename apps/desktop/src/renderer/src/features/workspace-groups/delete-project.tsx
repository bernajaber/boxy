import {type ReactNode, useState, useEffect} from 'react';

import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogHeader,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {viewState} from '@/lib/view-state';

import {forgetGroup} from './state';

type Impact = Awaited<ReturnType<typeof host.workspaceGroupImpact>>;

function count(n: number, word: string) {
  return n + ' ' + (n === 1 ? word : word + 's');
}

export function DeleteProject({
  workspaceId,
  groupId,
  onClose,
}: {
  workspaceId: string;
  groupId: string;
  onClose: () => void;
}): ReactNode {
  const [impact, setImpact] = useState<Impact>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void host
      .workspaceGroupImpact(workspaceId, groupId)
      .then(result => {
        if (active) setImpact(result);
      })
      .catch(err => {
        if (active) setError(ipcErrorMessage(err));
      });

    return () => {
      active = false;
    };
  }, [workspaceId, groupId]);

  async function remove() {
    if (!impact || busy || error) return;
    setBusy(true);

    try {
      await host.deleteWorkspaceGroup(workspaceId, groupId, impact.revision);
      forgetGroup(workspaceId, groupId);
      viewState.set('linear.' + workspaceId + '.' + groupId, undefined);
      onClose();
    } catch (err) {
      setError(ipcErrorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={next => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">
            {impact ? 'Delete ' + impact.name + '?' : 'Delete project'}
          </DialogTitle>
          <DialogDescription>This action cannot be undone.</DialogDescription>
        </DialogHeader>
        {impact && (
          <div className="space-y-3 text-sm">
            {/* An unused project holds nothing to move: its empty pinned thread goes with it. */}
            {impact.worktrees + impact.threads > 0 && (
              <p>
                <strong>
                  {impact.worktrees > 0 &&
                    count(impact.worktrees, 'worktree') + ' and '}
                  {count(impact.threads, 'thread')}
                </strong>{' '}
                will move to “No project”.
              </p>
            )}
            <p>
              Boxy will remove {count(impact.links, 'task or project link')} and
              all project notes.
            </p>
            {impact.memories > 0 && (
              <p>
                <strong>
                  {impact.memories === 1
                    ? '1 memory'
                    : impact.memories + ' memories'}
                </strong>{' '}
                will be deleted.
              </p>
            )}
            <p className="text-muted-ink">
              {impact.worktrees > 0 ? 'Git branches, files' : 'Files'},
              conversation history, and source tasks will not change.
            </p>
          </div>
        )}
        {!impact && !error && <output>Checking project contents…</output>}
        {error && (
          <p className="text-danger" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={!impact || !!error || busy}
            onClick={() => void remove()}
          >
            {busy ? 'Deleting…' : 'Delete project'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
