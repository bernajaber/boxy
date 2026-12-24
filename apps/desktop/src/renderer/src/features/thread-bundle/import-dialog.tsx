import type {ThreadImportPreview} from '@n8n-werk/protocol/host-api/thread-bundle';
import type {AppSettings, Project} from '@n8n-werk/protocol/host-api/types';
import {
  CheckIcon,
  CircleAlertIcon,
  GitBranchIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import {useEffect, useState} from 'react';

import {SpinnerIcon} from '@/components/icons';
import {SettingsSelect} from '@/components/settings-select';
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
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {formatTokens} from '@/lib/model-format';
import {relativeTime} from '@/lib/relative-time';

import {closeImport, listenForImports, useBundleState} from './bundle-store';
import {compareSettings, exporterApp, repoAt, repoLine} from './compare';
import {NoteQuote, Row, Rows, Section} from './parts';

/** The folder an imported thread's `$project` paths would point at: the project's first folder on this computer. */
const folderOf = (p: Project) =>
  p.sources.find(s => s.kind === 'folder')?.path ?? null;

/** Import thread: what the picked file is, which project it runs against, and how their setup differs from ours. */
export function ImportDialog({
  projects,
  activeProjectId,
  settings,
}: {
  projects: Project[];
  activeProjectId: string | null;
  settings: AppSettings | null | undefined;
}) {
  const {importing} = useBundleState();
  useEffect(listenForImports, []);

  return (
    <Dialog open={!!importing} onOpenChange={open => !open && closeImport()}>
      {importing && (
        <ImportContent
          key={importing.token}
          preview={importing}
          projects={projects}
          activeProjectId={activeProjectId}
          settings={settings}
        />
      )}
    </Dialog>
  );
}

function ImportContent({
  preview,
  projects,
  activeProjectId,
  settings,
}: {
  preview: ThreadImportPreview;
  projects: Project[];
  activeProjectId: string | null;
  settings: AppSettings | null | undefined;
}) {
  // Imports go into a project's Local checkout, so it needs a folder on this computer.
  const choices = projects.filter(p => folderOf(p));
  const [projectId, setProjectId] = useState(
    choices.find(p => p.id === activeProjectId)?.id ?? choices[0]?.id ?? '',
  );

  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const project = choices.find(p => p.id === projectId);
  const folder = project && folderOf(project);
  const conveyor = preview.source?.kind === 'conveyor';
  const ago = relativeTime(preview.exportedAt);
  const runtime = preview.runtime;
  const differ =
    runtime && settings
      ? compareSettings(runtime, settings, preview.ourModel?.id).filter(
          d => !d.same && d.name !== 'Model',
        )
      : [];

  const repos = preview.repos.filter(r => repoAt(r));

  const submit = async () => {
    if (!project || pending) return;
    setPending(true);
    setError(null);

    try {
      await host.importThread(preview.token, project.id);
      closeImport(true);
    } catch (err) {
      setError(ipcErrorMessage(err));
      setPending(false);
    }
  };

  return (
    <DialogContent className="sm:max-w-md">
      <form
        className="contents"
        onSubmit={e => {
          e.preventDefault();
          void submit();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {conveyor ? 'Import Conveyor session' : 'Import thread'}
          </DialogTitle>
          <DialogDescription>
            “{preview.title}”, {preview.turns}{' '}
            {preview.turns === 1 ? 'turn' : 'turns'}, exported{' '}
            {ago === 'now' ? 'just now' : `${ago} ago`}
            {!conveyor && ` from ${exporterApp(preview.app)}`}.{' '}
            {conveyor
              ? 'It opens as a new thread in Boxy. Nothing runs automatically.'
              : 'It opens as a thread of yours that you can read, fork and continue.'}
          </DialogDescription>
        </DialogHeader>

        {preview.note && <NoteQuote note={preview.note} />}

        <Section title="Workspace">
          {project ? (
            <div className="flex items-center justify-between gap-3 rounded-(--radius-control) border border-hairline-soft bg-surface-card px-2.5 py-2">
              <div className="min-w-0 type-small">
                <div className="text-ink">Run it against</div>
                <div className="type-caption break-words text-muted-soft">
                  File tools read and change {folder}. Their{' '}
                  <code>$project</code> paths point there.
                </div>
              </div>
              <SettingsSelect
                label={project.name}
                value={project.id}
                options={choices.map(p => ({
                  value: p.id,
                  label: p.name,
                  description: folderOf(p) ?? undefined,
                  singleLineDescription: true,
                }))}
                onValueChange={setProjectId}
                aria-label="Workspace"
              />
            </div>
          ) : (
            <Alert>
              <CircleAlertIcon />
              <AlertDescription>
                Add a workspace with a folder on this computer first; imported
                threads run in its Local checkout.
              </AlertDescription>
            </Alert>
          )}
        </Section>

        <Section title={conveyor ? 'Conveyor setup' : 'Their setup'}>
          <Rows>
            {runtime ? (
              <Row
                icon={
                  preview.ourModel?.id === runtime.model.id ? (
                    <CheckIcon />
                  ) : (
                    <TriangleAlertIcon />
                  )
                }
                tone={
                  preview.ourModel?.id === runtime.model.id ? undefined : 'warn'
                }
                title={runtime.model.name}
                note={
                  preview.ourModel?.id === runtime.model.id
                    ? 'Enabled here too, so the thread keeps it'
                    : preview.ourModel
                      ? `Not enabled here; it continues on ${preview.ourModel.name}`
                      : 'Not enabled here, and you have no model enabled'
                }
                meta={formatTokens(runtime.contextWindow.effective)}
              />
            ) : (
              <Row
                icon={<TriangleAlertIcon />}
                tone="warn"
                title="Their settings weren't in the file"
                note={
                  preview.ourModel
                    ? `It continues on ${preview.ourModel.name}`
                    : undefined
                }
              />
            )}
            {differ.length > 0 && (
              <Row
                icon={<TriangleAlertIcon />}
                tone="warn"
                title="Different settings"
                note={`${differ.map(d => `${d.name} ${d.theirs}`).join(', ')}. Yours are ${differ.map(d => d.ours).join(', ')}, and new turns use yours.`}
              />
            )}
            {repos.length > 0 && (
              <Row
                icon={<GitBranchIcon />}
                title={
                  repos.length === 1
                    ? `Their code was on ${repoAt(repos[0]!)}`
                    : 'Their code was in several repos'
                }
                note={
                  repos.length === 1
                    ? 'If yours is elsewhere, files may differ from what they saw.'
                    : repos.map(repoLine).join(' · ')
                }
              />
            )}
          </Rows>
        </Section>

        {error && (
          <Alert variant="destructive">
            <CircleAlertIcon />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <DialogFooter
          keys={[
            ['↵', 'Import'],
            ['esc', 'Cancel'],
          ]}
        >
          <Button variant="ghost" size="sm" onClick={() => closeImport()}>
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={!project || pending}>
            {pending && <SpinnerIcon size={13} />}
            Import
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
