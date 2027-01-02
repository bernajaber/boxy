import type {
  McpLocalClientInfo,
  McpRequest,
  McpSignInClient,
  McpView,
} from '@n8n-werk/protocol';

/** The OAuth clients the host has, and how to import a JSON clients file. */
export interface SignInFile {
  imported: McpSignInClient[];
  /** Preset clients configured locally with the user's own `client_id` / `client_secret`. */
  localClients: McpLocalClientInfo[];
  /** False on cloud-only hosts where local OAuth client configuration is unavailable. */
  canConfigureLocalClients?: boolean;
  /** Sends the file's contents to the host; throws when it isn't a sign-in file. */
  import: (file: string) => Promise<void>;
}

/** The sign-in file as the view has it, importing through `send` so the view updates. */
export function signInFileOf(
  view: McpView,
  send: (req: McpRequest) => Promise<void>,
): SignInFile {
  return {
    imported: view.clients,
    localClients: view.localClients ?? [],
    canConfigureLocalClients: view.canConfigureLocalClients,
    import: file => send({type: 'mcp.importClients', file}),
  };
}

export type N8nOnlyClient = 'google' | 'slack';

export function hasLocalClient(
  client: McpSignInClient | undefined,
  localClients?: readonly McpLocalClientInfo[],
): boolean {
  if (!client || !localClients?.length) return false;

  return localClients.some(c => c.client === client);
}

/**
 * Built-in OAuth clients whose shared n8n apps are not yet verified/published for external users.
 * Returns false once the user configures their own local OAuth client for that provider.
 */
export function isN8nOnlyClient(
  client: McpSignInClient | undefined,
  localClients?: readonly McpLocalClientInfo[],
): client is N8nOnlyClient {
  if (hasLocalClient(client, localClients)) return false;

  return client === 'google' || client === 'slack';
}

/**
 * Where the user picks the repositories Boxy's GitHub app can use. Signing in alone doesn't give it their private
 * ones: GitHub also wants the app installed on the account or organization that owns them.
 */
export const GITHUB_INSTALL_URL =
  'https://github.com/apps/n8n-werk/installations/new';

/** What signing in looks like for a server with a preset OAuth client. */
export function signInNote(
  client: McpSignInClient,
  name: string,
  isLocal = false,
): string {
  switch (client) {
    case 'google':
      return isLocal
        ? "Once it's added, sign in with your Google account using your local OAuth client. One sign-in covers Gmail, Drive, Calendar, Docs and Sheets."
        : "Once it's added, sign in with your Google account (configure your own Google OAuth client in Settings → MCP for external accounts). One sign-in covers Gmail, Drive, Calendar, Docs and Sheets.";
    case 'github':
      return "Once it's added, sign in with your GitHub account, then choose the repositories it can use.";
    case 'hubspot':
    case 'asana':
      return `Once it's added, sign in with your ${name} account.`;
    default:
      return isLocal
        ? `Once it's added, sign in to ${name} using your local OAuth client.`
        : `Once it's added, sign in to ${name} (configure your own ${name} OAuth client in Settings → MCP for external workspaces).`;
  }
}
