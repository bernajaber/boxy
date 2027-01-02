import type {
  McpLocalClientInfo,
  McpRequest,
  McpSignInClient,
  McpView,
} from '@n8n-werk/protocol';
import {DESKTOP_OAUTH_REDIRECT_URI} from '@n8n-werk/protocol/constants';
import {CircleAlertIcon, UploadIcon} from 'lucide-react';
import {useRef, useState} from 'react';

import {SpinnerIcon} from '@/components/icons';
import {
  SettingsCard,
  SettingsCount,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {Alert, AlertDescription} from '@/components/ui/alert';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {ipcErrorMessage} from '@/lib/ipc-error';

const PROVIDERS: readonly {
  id: McpSignInClient;
  label: string;
  hint: string;
}[] = [
  {
    id: 'google',
    label: 'Google',
    hint: 'Gmail, Drive, Calendar, Docs and Sheets',
  },
  {id: 'slack', label: 'Slack', hint: 'Personal or external Slack workspaces'},
  {id: 'github', label: 'GitHub', hint: 'GitHub MCP server'},
  {id: 'hubspot', label: 'HubSpot', hint: 'HubSpot MCP server'},
  {id: 'asana', label: 'Asana', hint: 'Asana MCP server'},
];

/**
 * Lets users configure their own local OAuth clients (`client_id` / `client_secret`) for preset MCP providers
 * and an optional custom HTTPS Client ID Metadata Document URL independent of `n8n-loop-*.run.app`.
 */
export function OAuthClientsSection({
  view,
  send,
}: {
  view: McpView;
  send: (req: McpRequest) => Promise<void>;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [editing, setEditing] = useState<McpSignInClient | 'metadata' | null>(
    null,
  );

  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [metadataUrl, setMetadataUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const localByProvider = new Map<McpSignInClient, McpLocalClientInfo>(
    (view.localClients ?? []).map(c => [c.client, c]),
  );

  const openProvider = (provider: McpSignInClient) => {
    setError(null);

    if (editing === provider) {
      setEditing(null);

      return;
    }

    const existing = localByProvider.get(provider);
    setClientId(existing?.clientId ?? '');
    setClientSecret('');
    setEditing(provider);
  };

  const openMetadata = () => {
    setError(null);

    if (editing === 'metadata') {
      setEditing(null);

      return;
    }

    setMetadataUrl(view.clientMetadataUrl ?? '');
    setEditing('metadata');
  };

  const saveProvider = async (provider: McpSignInClient) => {
    const trimmedId = clientId.trim();
    if (!trimmedId) return;
    setBusy(true);
    setError(null);

    try {
      await send({
        type: 'mcp.setClient',
        client: provider,
        clientId: trimmedId,
        ...(clientSecret.trim() ? {clientSecret: clientSecret.trim()} : {}),
      });

      setEditing(null);
      setClientId('');
      setClientSecret('');
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const removeProvider = async (provider: McpSignInClient) => {
    setBusy(true);
    setError(null);

    try {
      await send({type: 'mcp.setClient', client: provider, clientId: null});
      setEditing(null);
      setClientId('');
      setClientSecret('');
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const saveMetadataUrl = async (nextUrl: string | null) => {
    setBusy(true);
    setError(null);

    try {
      await send({type: 'mcp.setClientMetadataUrl', url: nextUrl});
      setEditing(null);
      setMetadataUrl('');
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const importJsonFile = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setError(null);

    try {
      await send({type: 'mcp.importClients', file: await file.text()});
      setEditing(null);
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setBusy(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  if (!view.canConfigureLocalClients) return null;

  const localCount = view.localClients?.length ?? 0;
  const metadataSource = view.clientMetadataSource ?? 'none';

  return (
    <SettingsSection
      title={
        <>
          OAuth clients <SettingsCount>{localCount}</SettingsCount>
        </>
      }
      hint="Use your own OAuth client ID and secret locally for Google, Slack, GitHub, HubSpot or Asana."
      actions={
        <>
          <input
            ref={fileInput}
            type="file"
            accept=".json,application/json"
            className="hidden"
            aria-label="Import OAuth clients JSON"
            onChange={e => void importJsonFile(e.target.files?.[0])}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => fileInput.current?.click()}
          >
            {busy ? <SpinnerIcon size={13} /> : <UploadIcon size={13} />}
            Import JSON
          </Button>
        </>
      }
    >
      {error && (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <SettingsCard>
        <SettingsRow
          title="Redirect URI"
          description={
            <span className="select-all break-all font-mono">
              {DESKTOP_OAUTH_REDIRECT_URI}
            </span>
          }
        />
        {PROVIDERS.map(provider => {
          const saved = localByProvider.get(provider.id);
          const isOpen = editing === provider.id;

          return (
            <div
              key={provider.id}
              className="border-t border-hairline-soft first:border-t-0"
            >
              <SettingsRow
                className="border-t-0"
                title={provider.label}
                description={
                  saved ? (
                    <span className="inline-flex max-w-full flex-wrap items-center gap-x-2">
                      <span className="truncate font-mono">
                        {saved.clientId}
                      </span>
                      <span>
                        {saved.hasSecret
                          ? 'Local client with secret'
                          : 'Local client'}
                      </span>
                    </span>
                  ) : (
                    provider.hint
                  )
                }
              >
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  aria-expanded={isOpen}
                  aria-label={`${saved ? 'Edit' : 'Configure'} ${provider.label} OAuth client`}
                  onClick={() => openProvider(provider.id)}
                >
                  {isOpen ? 'Cancel' : saved ? 'Edit' : 'Configure'}
                </Button>
              </SettingsRow>

              {isOpen && (
                <form
                  className="flex flex-col gap-2.5 pb-3.5"
                  onSubmit={e => {
                    e.preventDefault();
                    void saveProvider(provider.id);
                  }}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      value={clientId}
                      onChange={e => setClientId(e.target.value)}
                      placeholder="Client ID"
                      aria-label={`${provider.label} client ID`}
                      className="min-w-[200px] flex-1 font-mono"
                      spellCheck={false}
                      autoComplete="off"
                    />
                    <Input
                      type="password"
                      value={clientSecret}
                      onChange={e => setClientSecret(e.target.value)}
                      placeholder={
                        saved?.hasSecret
                          ? 'Client secret (saved, leave blank to keep)'
                          : 'Client secret (optional)'
                      }
                      aria-label={`${provider.label} client secret`}
                      className="min-w-[200px] flex-1"
                      autoComplete="off"
                    />
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    {saved && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="mr-auto text-error-ink hover:text-error-ink"
                        disabled={busy}
                        onClick={() => void removeProvider(provider.id)}
                      >
                        Remove
                      </Button>
                    )}
                    <Button
                      type="submit"
                      size="xs"
                      disabled={busy || !clientId.trim()}
                    >
                      Save
                    </Button>
                  </div>
                </form>
              )}
            </div>
          );
        })}

        <div className="border-t border-hairline-soft">
          <SettingsRow
            className="border-t-0"
            title="Client metadata URL"
            description={
              view.clientMetadataUrl ? (
                <span className="inline-flex max-w-full flex-wrap items-center gap-x-2">
                  <span className="truncate font-mono">
                    {view.clientMetadataUrl}
                  </span>
                  <span>
                    {metadataSource === 'saved'
                      ? 'Saved override · applies to new registrations'
                      : metadataSource === 'env'
                        ? 'Inherited from environment · applies to new registrations'
                        : 'Inherited from custom broker · applies to new registrations'}
                  </span>
                </span>
              ) : (
                'Dynamic registration (local Boxy metadata) · applies to new registrations'
              )
            }
          >
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              aria-expanded={editing === 'metadata'}
              aria-label={`${view.clientMetadataUrl ? 'Edit' : 'Configure'} client metadata URL`}
              onClick={openMetadata}
            >
              {editing === 'metadata'
                ? 'Cancel'
                : view.clientMetadataUrl
                  ? 'Edit'
                  : 'Configure'}
            </Button>
          </SettingsRow>

          {editing === 'metadata' && (
            <form
              className="flex flex-col gap-2.5 pb-3.5"
              onSubmit={e => {
                e.preventDefault();
                void saveMetadataUrl(metadataUrl.trim() || null);
              }}
            >
              <Input
                value={metadataUrl}
                onChange={e => setMetadataUrl(e.target.value)}
                placeholder="https://your-host.example/oauth/mcp/client-metadata.json"
                aria-label="Client metadata URL"
                className="font-mono"
                spellCheck={false}
                autoComplete="off"
              />
              <div className="flex items-center justify-end gap-2">
                {metadataSource === 'saved' && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="mr-auto text-error-ink hover:text-error-ink"
                    disabled={busy}
                    onClick={() => void saveMetadataUrl(null)}
                  >
                    Reset override
                  </Button>
                )}
                <Button type="submit" size="xs" disabled={busy}>
                  Save
                </Button>
              </div>
            </form>
          )}
        </div>
      </SettingsCard>
    </SettingsSection>
  );
}
