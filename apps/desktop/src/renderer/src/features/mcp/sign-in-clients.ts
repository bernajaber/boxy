import type {McpRequest, McpSignInClient, McpView} from '@n8n-werk/protocol';

/** The clients the host can sign in with, and how to import a file with more. */
export interface SignInFile {
  /** Ready to sign in with: imported, or n8n's own. */
  available: McpSignInClient[];
  /** From a file the user imported. */
  imported: McpSignInClient[];
  /** Sends the file's contents to the host; throws when it isn't a sign-in file. */
  import: (file: string) => Promise<void>;
}

/** The sign-in file as the view has it, importing through `send` so the view updates. */
export function signInFileOf(
  view: McpView,
  send: (req: McpRequest) => Promise<void>,
): SignInFile {
  return {
    available: view.clients,
    // Hosts from before this field don't say.
    imported: view.importedClients ?? [],
    import: file => send({type: 'mcp.importClients', file}),
  };
}

export type N8nOnlyClient = 'google' | 'slack';

/** Built-in OAuth clients whose apps are not yet verified/published for external users. An imported one is the user's. */
export function isN8nOnlyClient(
  client: McpSignInClient | undefined,
  imported: readonly McpSignInClient[] = [],
): client is N8nOnlyClient {
  return (
    (client === 'google' || client === 'slack') && !imported.includes(client)
  );
}

/**
 * Where the user picks the repositories n8n Werk's GitHub app can use. Signing in alone doesn't give it their private
 * ones: GitHub also wants the app installed on the account or organization that owns them.
 */
export const GITHUB_INSTALL_URL =
  'https://github.com/apps/n8n-werk/installations/new';

/** What signing in looks like for a server with a client from the file. */
export function signInNote(client: McpSignInClient, name: string): string {
  switch (client) {
    case 'google':
      return "Once it's added, sign in with your Google account. One sign-in covers Gmail, Drive, Calendar, Docs and Sheets.";
    case 'github':
      return "Once it's added, sign in with your GitHub account, then choose the repositories it can use.";
    default:
      return `Once it's added, sign in to ${name} with your account.`;
  }
}
