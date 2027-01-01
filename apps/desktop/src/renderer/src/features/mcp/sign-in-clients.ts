import type {McpSignInClient} from '@n8n-werk/protocol';

export type N8nOnlyClient = 'google' | 'slack';

/** Built-in OAuth clients whose apps are not yet verified/published for external users. */
export function isN8nOnlyClient(
  client: McpSignInClient | undefined,
): client is N8nOnlyClient {
  return client === 'google' || client === 'slack';
}

/**
 * Where the user picks the repositories Boxy's GitHub app can use. Signing in alone doesn't give it their private
 * ones: GitHub also wants the app installed on the account or organization that owns them.
 */
export const GITHUB_INSTALL_URL =
  'https://github.com/apps/n8n-werk/installations/new';

/** What signing in looks like for a server with a built-in OAuth client. */
export function signInNote(client: McpSignInClient, name: string): string {
  switch (client) {
    case 'google':
      return "Once it's added, sign in with your n8n Google account. One sign-in covers Gmail, Drive, Calendar, Docs and Sheets.";
    case 'github':
      return "Once it's added, sign in with your GitHub account, then choose the repositories it can use.";
    case 'hubspot':
    case 'asana':
      return `Once it's added, sign in with your ${name} account.`;
    default:
      return `Once it's added, sign in to ${name} with your n8n account.`;
  }
}
