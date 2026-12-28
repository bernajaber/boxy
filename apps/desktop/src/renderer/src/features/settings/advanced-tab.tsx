import type {FactoryResetWorktree} from '@n8n-werk/protocol/host-api/ipc';
import {TriangleAlertIcon} from 'lucide-react';
import {useRef, useState} from 'react';

import {
  SettingsCard,
  SettingsHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {local as localApi} from '@/lib/host';

import {ImportSection} from './import-section';

/** Worktrees named in the warning; the rest are counted. */
const NAMED = 5;

function filesLabel(files: number | null): string {
  if (files === null) return 'couldn’t be checked';

  return files === 1 ? '1 file' : `${files} files`;
}

function WorktreeWarning({worktrees}: {worktrees: FactoryResetWorktree[]}) {
  const more = worktrees.length - NAMED;

  return (
    <div className="flex gap-2.5 rounded-(--radius-control) bg-destructive/10 px-3 py-2.5 type-small text-destructive">
      <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
      <div className="min-w-0">
        <div className="font-medium">
          Uncommitted changes in these worktrees will be lost
        </div>
        <ul>
          {worktrees.slice(0, NAMED).map((w, i) => (
            <li key={i} className="break-words">
              {w.name} ({filesLabel(w.files)})
            </li>
          ))}
          {more > 0 && <li>and {more} more</li>}
        </ul>
      </div>
    </div>
  );
}

function ResetDialog({
  worktrees,
  open,
  onOpenChange,
}: {
  worktrees: FactoryResetWorktree[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);

  const reset = () => {
    setResetting(true);
    setError(null);

    // The app quits and reopens, so only a failure comes back.
    localApi()
      ?.factoryReset()
      .catch((err: unknown) => {
        setResetting(false);
        setError(err instanceof Error ? err.message : String(err));
      });
  };

  return (
    <Dialog open={open} onOpenChange={next => !resetting && onOpenChange(next)}>
      <DialogContent
        className="sm:max-w-md"
        initialFocus={cancel}
        showCloseButton={!resetting}
      >
        <DialogHeader>
          <DialogTitle>Reset Boxy to factory settings?</DialogTitle>
          <DialogDescription>
            The app restarts and takes you back to setup. You can’t undo this.
          </DialogDescription>
        </DialogHeader>
        <dl className="flex flex-col gap-3 type-small">
          <div className="flex flex-col gap-0.5">
            <dt className="font-medium text-ink">Deleted from this computer</dt>
            <dd className="text-pretty text-muted-ink">
              Threads, bots, memory, settings, API keys, MCP servers, skills,
              mods, themes, browser sign-ins and worktrees.
            </dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="font-medium text-ink">Kept</dt>
            <dd className="text-pretty text-muted-ink">
              Your workspace folders and their branches, and anything saved to
              your cloud account. If you’re signed in, you’ll be signed out.
            </dd>
          </div>
        </dl>
        <p className="text-pretty type-small text-muted-ink">
          You can use the app right away. Freeing up disk space may take a few
          more minutes in the background.
        </p>
        {worktrees.length > 0 && <WorktreeWarning worktrees={worktrees} />}
        {error && (
          <p role="alert" className="type-small text-destructive">
            Couldn’t reset: {error}
          </p>
        )}
        <DialogFooter>
          <Button
            ref={cancel}
            variant="outline"
            disabled={resetting}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button variant="destructive" disabled={resetting} onClick={reset}>
            {resetting ? 'Resetting…' : 'Reset and restart'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function AdvancedTab({blurb}: {blurb: string}) {
  const [open, setOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [worktrees, setWorktrees] = useState<FactoryResetWorktree[]>([]);
  const [error, setError] = useState<string | null>(null);

  // The dialog opens once it can say what would be lost, so the warning never appears after the user has decided.
  const ask = async () => {
    const local = localApi();
    if (!local) return;
    setChecking(true);
    setError(null);

    try {
      setWorktrees(await local.factoryResetWorktrees());
      setOpen(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  };

  return (
    <>
      <SettingsHeader title="Advanced" description={blurb} />
      <ImportSection />
      <SettingsSection
        title="Reset"
        hint="Start over as if you’d just installed the app."
      >
        <SettingsCard>
          <SettingsRow
            title="Reset to factory settings"
            description={
              error
                ? `Couldn’t check your worktrees: ${error}`
                : 'Deletes all Boxy data on this computer and takes you back to setup.'
            }
          >
            <Button
              variant="destructive"
              disabled={checking}
              onClick={() => void ask()}
            >
              {checking ? 'Checking…' : 'Reset…'}
            </Button>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
      <ResetDialog worktrees={worktrees} open={open} onOpenChange={setOpen} />
    </>
  );
}
