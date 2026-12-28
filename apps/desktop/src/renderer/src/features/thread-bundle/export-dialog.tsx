import type {ThreadExportSummary} from '@n8n-werk/protocol/host-api/thread-bundle';
import {CheckIcon, CircleAlertIcon, TriangleAlertIcon} from 'lucide-react';
import {useEffect, useState} from 'react';

import {SpinnerIcon} from '@/components/icons';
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
import {Label} from '@/components/ui/label';
import {Textarea} from '@/components/ui/textarea';
import {formatSyncBytes as formatBytes} from '@/lib/account';
import {host, local} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';
import {isShortcut, shortcutHint} from '@/lib/shortcuts';

import {closeExport, useBundleState} from './bundle-store';
import {Row, Rows, Section} from './parts';

/** Report a problem: builds the file, shows what's in it, then asks where to save. */
export function ExportDialog() {
  const {exporting} = useBundleState();

  return (
    <Dialog open={!!exporting} onOpenChange={open => !open && closeExport()}>
      {exporting && (
        <ExportContent key={exporting.threadId} threadId={exporting.threadId} />
      )}
    </Dialog>
  );
}

function ExportContent({threadId}: {threadId: string}) {
  const [summary, setSummary] = useState<ThreadExportSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    let token: string | undefined;
    host.prepareThreadExport(threadId).then(
      s => {
        token = s.token;
        if (live) setSummary(s);
        else void host.discardThreadExport(s.token);
      },
      err => live && setError(ipcErrorMessage(err)),
    );

    // Closing without saving lets the host drop the prepared file. After a save it's gone already; dropping is a no-op.
    return () => {
      live = false;
      if (token) void host.discardThreadExport(token);
    };
  }, [threadId]);

  const save = async () => {
    const api = local();
    if (!summary || !api || saving) return;
    setSaving(true);
    setError(null);

    try {
      const path = await api.saveThreadExport(summary.token, note.trim());
      if (!path) return;
      notify('Saved Report');
      closeExport();
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <DialogContent className="sm:max-w-xl">
      <form
        className="contents"
        onSubmit={e => {
          e.preventDefault();
          void save();
        }}
      >
        <DialogHeader>
          <DialogTitle>Report a problem</DialogTitle>
          <DialogDescription>
            Saves this thread as one file on your computer. Nothing is uploaded.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-1.5">
          <Label
            htmlFor="export-note"
            className="type-caption font-medium text-muted-ink"
          >
            What went wrong?
          </Label>
          <Textarea
            id="export-note"
            rows={2}
            autoFocus
            maxLength={10_000}
            placeholder="e.g. it said the tests pass, but they didn't"
            value={note}
            onChange={e => setNote(e.target.value)}
            onKeyDown={e => {
              if (isShortcut('submit-field', e)) {
                e.preventDefault();
                void save();
              }
            }}
          />
        </div>

        {!summary && !error && (
          <div className="flex items-center gap-2 type-small text-muted-ink">
            <SpinnerIcon size={13} /> Gathering the thread…
          </div>
        )}

        {summary && (
          <>
            <Section title={`Included · ${formatBytes(summary.bytes)}`}>
              <Rows>
                {summary.parts.map(p => (
                  <Row
                    key={p.label}
                    icon={<CheckIcon />}
                    title={p.label}
                    meta={formatBytes(p.bytes)}
                  />
                ))}
                {summary.missing.map(m => (
                  <Row
                    key={m}
                    icon={<TriangleAlertIcon />}
                    tone="warn"
                    title={`Left out: ${m}`}
                    note="Couldn't be read; the rest of the file is complete."
                  />
                ))}
              </Rows>
            </Section>
          </>
        )}

        <p className="type-caption text-muted-ink">
          Your report includes this conversation, which may contain content from
          connected services such as Gmail or Drive. The n8n team reads it to
          fix the issue.
        </p>

        {error && (
          <Alert variant="destructive">
            <CircleAlertIcon />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <DialogFooter
          keys={[
            [shortcutHint('submit-field', '↵') ?? '↵', 'Export'],
            ['esc', 'Cancel'],
          ]}
        >
          <Button variant="ghost" size="sm" onClick={closeExport}>
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={!summary || saving}>
            {saving && <SpinnerIcon size={13} />}
            Export…
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
