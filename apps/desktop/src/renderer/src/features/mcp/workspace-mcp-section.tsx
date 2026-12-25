import type {McpServerStatus} from '@n8n-werk/protocol';
import {CircleAlertIcon} from 'lucide-react';
import {type ReactElement, useState} from 'react';

import {SpinnerIcon} from '@/components/icons';
import {
  SettingsCard,
  SettingsCount,
  SettingsGroup,
  SettingsGroupHead,
  SettingsGroupHint,
  SettingsGroupTitle,
} from '@/components/settings-group';
import {Alert, AlertDescription} from '@/components/ui/alert';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {ipcErrorMessage} from '@/lib/ipc-error';

import {ServerDialog} from './server-dialog';
import {ServerRow, ServerTile} from './server-row';
import {serverRowActions, type ServerRowActions} from './server-status';
import {signInFileOf} from './sign-in-clients';
import {useMcpView} from './use-mcp-view';

const commandLine = (s: McpServerStatus) =>
  s.config.url ?? [s.config.command, ...(s.config.args ?? [])].join(' ');

/** The global and repository MCP servers available in one workspace's main checkout. */
export function WorkspaceMcpSection({
  projectId,
  projectDirs,
}: {
  projectId: string;
  /** Unsaved folders, when the workspace form is being edited. */
  projectDirs?: readonly string[];
}): ReactElement | null {
  const {view, error, send, run} = useMcpView({projectId, projectDirs});
  const [editing, setEditing] = useState<McpServerStatus | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [approvalError, setApprovalError] = useState<string | null>(null);

  if (!view) return null;

  const signInFile = signInFileOf(view, send);

  const entriesFor = (file: (typeof view.untrustedFiles)[number]) =>
    file.servers ??
    view.servers
      .filter(s => s.scope === 'project' && s.file === file.file)
      .map(s => ({name: s.name, config: s.config, shadowed: false}));

  const reviewEntries = view.untrustedFiles.flatMap(entriesFor);

  const actions = (s: McpServerStatus): ServerRowActions => {
    const all = serverRowActions(s, run, () => setEditing(s));

    // Repository files are read-only. Their connections can still be retried and signed in here.
    return s.scope === 'project'
      ? {
          restart: all.restart,
          signIn: all.signIn,
          cancelSignIn: all.cancelSignIn,
          signOut: all.signOut,
        }
      : all;
  };

  const approve = async () => {
    setBusy(true);
    setApprovalError(null);

    try {
      await send({
        type: 'mcp.trust',
        projectId,
        files: view.untrustedFiles.map(({file, hash}) => ({file, hash})),
      });

      setReviewing(false);
    } catch (err) {
      setApprovalError(ipcErrorMessage(err));
      // A stale review picks up the current files and hashes, ready to review again.
      await send({type: 'mcp.list'}).catch(() => {});
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsGroup>
      <SettingsGroupHead>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <SettingsGroupTitle>
            MCP servers <SettingsCount>{view.servers.length}</SettingsCount>
          </SettingsGroupTitle>
          <SettingsGroupHint>
            {projectDirs
              ? 'Global connections and repository .mcp.json servers from the selected folders. Repository servers start after you save.'
              : 'Global connections and repository .mcp.json servers available in this workspace. Repository configs are read-only here.'}
          </SettingsGroupHint>
        </div>
        {view.untrustedFiles.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              setApprovalError(null);
              setReviewing(true);
            }}
          >
            Review and approve
          </Button>
        )}
      </SettingsGroupHead>

      {(error || view.problems.length > 0) && (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertDescription>
            {error ??
              view.problems.map(p => `${p.file}: ${p.error}`).join('\n')}
          </AlertDescription>
        </Alert>
      )}

      <SettingsCard>
        {view.servers.length === 0 ? (
          <p className="py-4 type-small text-muted-ink">
            No MCP servers configured for this workspace.
          </p>
        ) : (
          view.servers.map(s => (
            <ServerRow
              key={`${s.scope}:${s.name}`}
              server={s}
              description={`${s.scope === 'project' ? 'Repository' : 'Global'} · ${commandLine(s)}`}
              actions={actions(s)}
              canSaveSecrets={view.canSaveSecrets}
              signInFile={signInFile}
              readOnly={Boolean(projectDirs)}
            />
          ))
        )}
      </SettingsCard>

      {editing && (
        <ServerDialog
          server={editing}
          where="in every workspace"
          onClose={() => setEditing(null)}
          onSave={async entries => {
            for (const {name, config} of entries)
              await send({type: 'mcp.save', name, config});

            if (!entries.some(e => e.name === editing.name))
              await send({type: 'mcp.remove', name: editing.name});
          }}
          taken={view.servers.map(s => s.name)}
        />
      )}

      <Dialog
        open={reviewing}
        onOpenChange={open => {
          setReviewing(open);
          if (!open) setApprovalError(null);
        }}
      >
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Allow repository MCP servers?</DialogTitle>
            <DialogDescription>
              Review each config. Any later change needs approval again.
            </DialogDescription>
          </DialogHeader>

          <div className="flex max-h-80 flex-col gap-4 overflow-auto">
            {view.untrustedFiles.map(file => (
              <div key={file.file} className="flex min-w-0 flex-col gap-2">
                <span
                  className="truncate type-caption font-mono text-muted-ink"
                  title={file.file}
                >
                  {file.file}
                </span>
                {entriesFor(file).map(s => (
                  <div key={s.name} className="flex flex-col gap-1">
                    <div className="flex items-center gap-2">
                      <ServerTile
                        server={{config: s.config}}
                        className="size-6"
                      />
                      <span className="type-small text-ink">{s.name}</span>
                      {s.shadowed && (
                        <span className="rounded-full border border-hairline px-1.5 py-0.5 type-caption text-muted-ink">
                          Shadowed
                        </span>
                      )}
                    </div>
                    <pre className="max-h-48 overflow-auto rounded-(--radius-control) bg-surface-card px-3 py-2 font-mono text-[11px] whitespace-pre-wrap text-body">
                      {JSON.stringify(s.config, null, 2)}
                    </pre>
                  </div>
                ))}
              </div>
            ))}
          </div>

          {reviewEntries.some(s => s.config.command) && (
            <p className="type-caption text-muted-ink">
              Command servers run on this computer as you, outside the sandbox.
            </p>
          )}
          <p className="type-caption text-muted-ink">
            Approved servers can use the environment variables or saved secrets
            named in their configs.
          </p>

          {approvalError && (
            <Alert variant="destructive">
              <CircleAlertIcon />
              <AlertDescription>{approvalError}</AlertDescription>
            </Alert>
          )}

          <DialogFooter>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setReviewing(false)}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => void approve()}
              disabled={busy || view.untrustedFiles.length === 0}
            >
              {busy && <SpinnerIcon size={13} />}
              Allow servers
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsGroup>
  );
}
