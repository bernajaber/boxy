import type {McpSignInClient} from '@n8n-werk/protocol';
import {useRef, useState} from 'react';

import {CheckIcon, KeyIcon, SpinnerIcon} from '@/components/icons';
import {Button} from '@/components/ui/button';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {cn} from '@/lib/utils';

import type {SignInFile} from './sign-in-clients';

const NAMES: Record<McpSignInClient, string> = {
  google: 'Google',
  slack: 'Slack',
  github: 'GitHub',
};

function formatNames(clients: readonly McpSignInClient[]): string {
  const names = clients.map(c => NAMES[c]);
  if (names.length <= 1) return names[0] ?? '';
  if (names.length === 2) return `${names[0]} and ${names[1]}`;

  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/**
 * Asks for the n8n sign-in file, which holds the Google, Slack and GitHub clients n8n made for its colleagues, for a
 * server that signs in with one. Once imported it says so, with a way to replace it. When n8n's own client works without
 * the file, it offers to use another client instead.
 */
export function SignInFileField({
  client,
  file,
  disabled,
}: {
  /** The client the server needs from the file. */
  client: McpSignInClient;
  file: SignInFile;
  disabled?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const imported = file.imported.includes(client);
  const optional = file.available.includes(client);

  const read = async (chosen: File | undefined) => {
    if (!chosen) return;
    setBusy(true);
    setError(null);

    try {
      await file.import(await chosen.text());
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  };

  const picker = (
    <input
      ref={input}
      type="file"
      accept=".json,application/json"
      className="hidden"
      aria-label="n8n sign-in file"
      onChange={e => void read(e.target.files?.[0])}
    />
  );

  if (imported)
    return (
      <div className="flex items-center gap-3 rounded-(--radius-control) bg-surface-card px-3 py-2.5">
        {picker}
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-surface text-ink">
          <CheckIcon size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate type-small text-ink">Your OAuth client</p>
          <p className="truncate type-caption text-muted-ink">
            {formatNames(file.imported)} · saved on this computer
          </p>
          {error && <p className="type-caption text-error-ink">{error}</p>}
        </div>
        <Button
          size="xs"
          variant="ghost"
          onClick={() => input.current?.click()}
          disabled={disabled || busy}
        >
          {busy && <SpinnerIcon size={12} />}
          Replace
        </Button>
      </div>
    );

  return (
    <div className="flex flex-col gap-2">
      <div
        className={cn(
          'flex items-center gap-3 rounded-(--radius-control) border border-dashed border-hairline px-3 py-3',
          dragging && 'border-ink bg-surface-card',
        )}
        onDragOver={e => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={e => {
          e.preventDefault();
          setDragging(false);
          if (!disabled) void read(e.dataTransfer.files[0]);
        }}
      >
        {picker}
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-surface-card text-muted-ink">
          <KeyIcon size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="type-small text-ink">
            {optional ? 'Use your own OAuth client' : 'n8n sign-in file'}
          </p>
          <p className="type-caption text-muted-ink">
            {!optional
              ? 'Signs you in to GitHub, Slack and Google (Gmail, Drive, Calendar, Docs, Sheets). Choose it or drop it here.'
              : client === 'google'
                ? 'Optional. The JSON file of a desktop client from Google Cloud.'
                : `Optional. A JSON file like {"${client}": {"client_id": "…", "client_secret": "…"}}.`}
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          onClick={() => input.current?.click()}
          disabled={disabled || busy}
        >
          {busy && <SpinnerIcon size={13} />}
          Choose file…
        </Button>
      </div>
      {error && <p className="type-caption text-error-ink">{error}</p>}
    </div>
  );
}
