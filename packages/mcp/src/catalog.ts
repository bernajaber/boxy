import {
  type McpCatalog,
  McpCatalogEntry,
  type McpCatalogQuery,
  type McpServerConfig,
  mcpSecretRefs,
} from '@n8n-werk/protocol';
import {z} from 'zod';

import {
  CALENDAR_ICON,
  DOCS_ICON,
  DRIVE_ICON,
  GMAIL_ICON,
  SHEETS_ICON,
} from './google-icons.ts';
import type {IconFinder} from './icons.ts';

type Curated = Omit<McpCatalogEntry, 'source' | 'icon'> & {
  /** The vendor's site, where its logo is found. */
  site: string;
  /** Additional vendor-owned domains that share this entry's bundled logo. */
  sites?: readonly string[];
  /** A bundled logo (data URL), used instead of looking one up on the site. */
  icon?: string;
  /** More words people search for it by. */
  tags?: string[];
};

/** The official n8n symbol in n8n's brand pink, from https://guidelines.n8n.design (logo/symbol). */
const N8N_ICON = `data:image/svg+xml;base64,${Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -72 240 240"><path fill="#EA4B71" d="M48 96C52.5 96 54 94.5 54 90V78C54 60 60 54 78 54H90C108 54 114 60 114 78V90C114 94.5 115.5 96 120 96C124.5 96 126 94.5 126 90V78C126 60 132 54 150 54H162C180 54 186 60 186 78V90C186 94.5 187.5 96 192 96C196.5 96 198 94.5 198 90V78C198 60 204 54 222 54H234C238.5 54 240 52.5 240 48C240 43.5 238.5 42 234 42H222C204 42 198 36 198 18V6C198 1.5 196.5 0 192 0C187.5 0 186 1.5 186 6V18C186 36 180 42 162 42H150C132 42 126 36 126 18V6C126 1.5 124.5 0 120 0C115.5 0 114 1.5 114 6V18C114 36 108 42 90 42H78C60 42 54 36 54 18V6C54 1.5 52.5 0 48 0C43.5 0 42 1.5 42 6V18C42 36 36 42 18 42H6C1.5 42 0 43.5 0 48C0 52.5 1.5 54 6 54H18C36 54 42 60 42 78V90C42 94.5 43.5 96 48 96Z"/></svg>',
).toString('base64')}`;

/**
 * Todoist's mark in brand red (#E44332), bundled because its MCP server lives on ai.todoist.net,
 * which has no site logo to fetch.
 */
const TODOIST_ICON = `data:image/svg+xml;base64,${Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 290 290"><rect x="4" y="4" width="282" height="282" rx="35" fill="#fff"/><path fill="#E44332" d="m277 2839c-117-28-223-126-257-237-19-61-20-90-18-317l3-250 253-144c206-117 261-144 292-144 32 0 125 49 549 288 572 322 526 304 631 241 57-33 76-70 48-93-7-6-274-159-593-339-566-320-581-328-635-328-52 0-66 6-270 123-118 68-230 132-248 143l-33 20 3-107 3-108 245-140c233-134 248-141 300-141 54 0 67 7 516 261 529 300 535 303 566 303 13 0 52-17 88-38 57-33 65-41 65-67 0-27-9-34-105-89-926-524-1096-616-1130-616-28 0-92 32-286 141-137 78-252 143-256 146-5 2-8-49-8-114v-119l253-144c221-127 257-144 297-144s96 28 545 282c375 211 509 282 534 282 19 0 59-15 97-36 55-31 64-40 64-64 0-27-28-44-577-353-318-179-592-332-610-341-61-30-55-33-382 153-116 67-213 121-216 121s-5-114-5-254c0-227 2-261 20-320 27-87 103-171 192-212l63-29h1170 1170l67 32c81 38 142 97 177 172l26 56v1135 1135l-26 56c-35 75-96 134-177 172l-67 32-1150 2c-649 1-1166-3-1188-8z" transform="matrix(.1 0 0 -.1 0 290)"/></svg>',
).toString('base64')}`;

function normalizeUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

function hostMatchesSite(url: string, site: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    const target = site.toLowerCase();

    return host === target || host.endsWith(`.${target}`);
  } catch {
    return false;
  }
}

/** The bundled logo of the curated server a config came from, matched by its URL or vendor domain. */
export function curatedIcon(config: McpServerConfig): string | undefined {
  const {url} = config;
  if (!url) return undefined;
  const normalized = normalizeUrl(url);

  return (
    CURATED.find(
      e => e.icon && e.config.url && normalizeUrl(e.config.url) === normalized,
    )?.icon ??
    CURATED.find(
      e =>
        e.icon &&
        [e.site, ...(e.sites ?? [])].some(site => hostMatchesSite(url, site)),
    )?.icon
  );
}

/** The display name of the curated server a config came from, matched by its URL. */
export function curatedName(config: McpServerConfig): string | undefined {
  if (!config.url) return undefined;
  const normalized = normalizeUrl(config.url);

  return CURATED.find(
    e => e.config.url && normalizeUrl(e.config.url) === normalized,
  )?.name;
}

export const N8N_MCP_URL = '${N8N_INSTANCE_URL}/mcp-server/http';
const instanceUrl = {
  name: 'N8N_INSTANCE_URL',
  label: 'n8n instance URL',
  placeholder: 'https://your-instance.app.n8n.cloud',
  kind: 'url',
} as const;

const oauth = {auth: 'oauth' as const, secrets: []};
const none = {auth: 'none' as const, secrets: []};

/**
 * Servers whose config was checked against the vendor's docs, and for OAuth ones that the endpoint offers CIMD or
 * dynamic client registration (n8n Werk signs in as its own client), or that it signs in with a built-in OAuth client
 * (`client`). GitHub's, Slack's, Google's, HubSpot's and Asana's servers have no dynamic client registration. Figma's
 * remote server refuses to register n8n Werk (403), so it's listed as the Figma desktop app's local server. Checked
 * November 2026; HubSpot, Asana and the expanded developer catalog December 2026.
 */
export const CURATED: readonly Curated[] = [
  {
    id: 'n8n',
    server: 'n8n',
    name: 'n8n',
    description: 'Find, run and build workflows.',
    homepage: 'https://docs.n8n.io/advanced-ai/accessing-n8n-mcp-server/',
    site: 'n8n.io',
    sites: ['n8n.cloud'],
    tags: ['workflows', 'automation'],
    icon: N8N_ICON,
    config: {url: N8N_MCP_URL},
    auth: 'oauth',
    secrets: [instanceUrl],
    tokenAuth: {
      config: {
        url: N8N_MCP_URL,
        headers: {Authorization: 'Bearer ${N8N_MCP_TOKEN}'},
      },
      secrets: [
        instanceUrl,
        {
          name: 'N8N_MCP_TOKEN',
          label: 'n8n MCP access token',
          help: 'https://docs.n8n.io/advanced-ai/accessing-n8n-mcp-server/',
        },
      ],
    },
  },
  {
    id: 'github',
    server: 'github',
    name: 'GitHub',
    description: 'Repositories, issues, pull requests and Actions.',
    homepage: 'https://github.com/github/github-mcp-server',
    site: 'github.com',
    tags: ['git', 'code', 'pull requests'],
    // GitHub's OAuth has no dynamic client registration, so it signs in with n8n's built-in GitHub app.
    config: {url: 'https://api.githubcopilot.com/mcp/'},
    ...oauth,
    client: 'github',
  },
  {
    id: 'slack',
    server: 'slack',
    name: 'Slack',
    description: 'Search, read and send messages, canvases and files.',
    homepage: 'https://docs.slack.dev/ai/mcp-server/',
    site: 'slack.com',
    tags: ['chat', 'messages', 'channels'],
    // Only Marketplace and internal Slack apps may use it, and it can't register n8n Werk as a client, so it signs
    // in with n8n's built-in Slack app.
    config: {url: 'https://mcp.slack.com/mcp'},
    ...oauth,
    client: 'slack',
  },
  // Google's own servers (Workspace Developer Preview) take no client registration either: they sign in with n8n's
  // built-in Google client, once for all of them.
  {
    id: 'gmail',
    server: 'gmail',
    name: 'Gmail',
    description: 'Search and read mail, write drafts, send.',
    homepage:
      'https://developers.google.com/workspace/guides/configure-mcp-servers',
    site: 'mail.google.com',
    icon: GMAIL_ICON,
    tags: ['email', 'mail', 'google', 'inbox'],
    config: {url: 'https://gmailmcp.googleapis.com/mcp/v1'},
    ...oauth,
    client: 'google',
  },
  {
    id: 'google-drive',
    server: 'google-drive',
    name: 'Google Drive',
    description: 'Find, read and create Drive files.',
    homepage:
      'https://developers.google.com/workspace/guides/configure-mcp-servers',
    site: 'drive.google.com',
    icon: DRIVE_ICON,
    tags: ['files', 'drive', 'google', 'storage'],
    config: {url: 'https://drivemcp.googleapis.com/mcp/v1'},
    ...oauth,
    client: 'google',
  },
  {
    id: 'google-calendar',
    server: 'google-calendar',
    name: 'Google Calendar',
    description: 'Events, free time and invitations.',
    homepage:
      'https://developers.google.com/workspace/guides/configure-mcp-servers',
    site: 'calendar.google.com',
    icon: CALENDAR_ICON,
    tags: ['calendar', 'meetings', 'events', 'google'],
    config: {url: 'https://calendarmcp.googleapis.com/mcp/v1'},
    ...oauth,
    client: 'google',
  },
  {
    id: 'google-docs',
    server: 'google-docs',
    name: 'Google Docs',
    description: 'Read and edit Google Docs.',
    homepage:
      'https://developers.google.com/workspace/docs/api/guides/configure-mcp-server',
    site: 'docs.google.com',
    icon: DOCS_ICON,
    tags: ['docs', 'documents', 'google', 'writing'],
    config: {url: 'https://docsmcp.googleapis.com/mcp/v1'},
    ...oauth,
    client: 'google',
  },
  {
    id: 'google-sheets',
    server: 'google-sheets',
    name: 'Google Sheets',
    description: 'Read spreadsheets, write values and formulas.',
    homepage:
      'https://developers.google.com/workspace/sheets/api/guides/configure-mcp-server',
    site: 'sheets.google.com',
    icon: SHEETS_ICON,
    tags: ['sheets', 'spreadsheets', 'google', 'tables'],
    config: {url: 'https://sheetsmcp.googleapis.com/mcp/v1'},
    ...oauth,
    client: 'google',
  },
  {
    id: 'linear',
    server: 'linear',
    name: 'Linear',
    description: 'Issues, projects and comments in Linear.',
    homepage: 'https://linear.app/docs/mcp',
    site: 'linear.app',
    tags: ['issues', 'tickets', 'project management'],
    config: {url: 'https://mcp.linear.app/mcp'},
    ...oauth,
  },
  {
    id: 'notion',
    server: 'notion',
    name: 'Notion',
    description: 'Search, read and edit your Notion pages and databases.',
    homepage: 'https://developers.notion.com/docs/mcp',
    site: 'notion.com',
    tags: ['docs', 'wiki', 'notes'],
    config: {url: 'https://mcp.notion.com/mcp'},
    ...oauth,
  },
  {
    id: 'todoist',
    server: 'todoist',
    name: 'Todoist',
    description: 'Create, read and update your Todoist tasks and projects.',
    homepage:
      'https://www.todoist.com/help/todoist/todoist-and-ai/use-todoist-in-claude-code-b1USJ4HB3',
    site: 'todoist.com',
    icon: TODOIST_ICON,
    tags: ['tasks', 'todos', 'productivity', 'projects'],
    config: {url: 'https://ai.todoist.net/mcp'},
    ...oauth,
  },
  {
    id: 'asana',
    server: 'asana',
    name: 'Asana',
    description: 'Tasks, projects and portfolios in Asana.',
    homepage: 'https://developers.asana.com/docs/using-asanas-mcp-server',
    site: 'asana.com',
    tags: ['tasks', 'projects', 'project management'],
    // Asana only takes apps made in its developer console, so it signs in with n8n's.
    config: {url: 'https://mcp.asana.com/v2/mcp'},
    ...oauth,
    client: 'asana',
  },
  {
    id: 'qontext',
    server: 'qontext',
    name: 'Qontext',
    description:
      'Search, read and write files in your Qontext context repository.',
    homepage: 'https://docs.qontext.ai/interfaces/MCP',
    site: 'qontext.ai',
    tags: ['context', 'knowledge', 'docs', 'files'],
    config: {url: 'https://api.qontext.ai/mcp'},
    ...oauth,
  },
  {
    id: 'sentry',
    server: 'sentry',
    name: 'Sentry',
    description: 'Errors, issues and performance data from Sentry.',
    homepage: 'https://docs.sentry.io/product/sentry-mcp/',
    site: 'sentry.io',
    tags: ['errors', 'monitoring', 'crashes'],
    config: {url: 'https://mcp.sentry.dev/mcp'},
    ...oauth,
  },
  {
    id: 'atlassian',
    server: 'atlassian',
    name: 'Atlassian',
    description: 'Jira issues and Confluence pages.',
    homepage: 'https://github.com/atlassian/atlassian-mcp-server',
    site: 'atlassian.com',
    tags: ['jira', 'confluence', 'issues', 'wiki'],
    config: {url: 'https://mcp.atlassian.com/v1/mcp'},
    ...oauth,
  },
  {
    id: 'figma',
    server: 'figma',
    name: 'Figma',
    description:
      'Designs, components and variables from the Figma desktop app on this computer.',
    homepage: 'https://developers.figma.com/docs/figma-mcp-server/',
    site: 'figma.com',
    tags: ['design', 'ui', 'mockups'],
    // Served by the desktop app once its MCP server is turned on (Preferences → Enable Dev Mode MCP Server).
    config: {url: 'http://127.0.0.1:3845/mcp'},
    ...none,
  },
  {
    id: 'miro',
    server: 'miro',
    name: 'Miro',
    description:
      'Read and create Miro boards: diagrams, docs, sticky notes and tables.',
    homepage: 'https://developers.miro.com/docs/miro-mcp',
    site: 'miro.com',
    tags: ['whiteboard', 'boards', 'diagrams', 'design'],
    config: {url: 'https://mcp.miro.com/'},
    ...oauth,
  },
  {
    id: 'posthog',
    server: 'posthog',
    name: 'PostHog',
    description: 'Product analytics, feature flags and experiments.',
    homepage: 'https://posthog.com/docs/model-context-protocol',
    site: 'posthog.com',
    tags: ['analytics', 'feature flags'],
    config: {url: 'https://mcp.posthog.com/mcp'},
    ...oauth,
  },
  {
    id: 'stripe',
    server: 'stripe',
    name: 'Stripe',
    description: "Customers, payments, subscriptions and Stripe's docs.",
    homepage: 'https://docs.stripe.com/mcp',
    site: 'stripe.com',
    tags: ['payments', 'billing'],
    config: {url: 'https://mcp.stripe.com'},
    ...oauth,
  },
  {
    id: 'hubspot',
    server: 'hubspot',
    name: 'HubSpot',
    description: 'Contacts, companies, deals and tickets in HubSpot.',
    homepage:
      'https://developers.hubspot.com/docs/apps/developer-platform/build-apps/integrate-with-the-remote-hubspot-mcp-server',
    site: 'hubspot.com',
    tags: ['crm', 'sales', 'marketing', 'customers'],
    // HubSpot only takes connectors made in a HubSpot account, so it signs in with n8n's.
    config: {url: 'https://mcp.hubspot.com'},
    ...oauth,
    client: 'hubspot',
  },
  {
    id: 'plain',
    server: 'plain',
    name: 'Plain',
    description:
      'Customer support threads, customers, companies, labels and help center articles.',
    homepage: 'https://plain.com/docs/integrations/mcp-server',
    site: 'plain.com',
    tags: ['support', 'tickets', 'customers', 'helpdesk', 'threads'],
    config: {url: 'https://mcp.plain.com/mcp'},
    ...oauth,
  },
  {
    id: 'hibob',
    server: 'hibob',
    name: 'HiBob',
    description:
      'People directory, time off, attendance, tasks and HR reports.',
    homepage: 'https://apidocs.hibob.com/docs/hibob-mcp-connector',
    site: 'hibob.com',
    tags: ['hr', 'people', 'bob', 'time off', 'pto'],
    config: {url: 'https://mcp.hibob.com/mcp/public'},
    ...oauth,
  },
  {
    id: 'supabase',
    server: 'supabase',
    name: 'Supabase',
    description: 'Supabase projects: database, tables, migrations and logs.',
    homepage: 'https://supabase.com/docs/guides/getting-started/mcp',
    site: 'supabase.com',
    tags: ['database', 'postgres', 'sql'],
    config: {url: 'https://mcp.supabase.com/mcp'},
    ...oauth,
  },
  {
    id: 'neon',
    server: 'neon',
    name: 'Neon',
    description: 'Neon Postgres projects, branches and queries.',
    homepage: 'https://neon.com/docs/ai/neon-mcp-server',
    site: 'neon.com',
    tags: ['database', 'postgres', 'sql'],
    config: {url: 'https://mcp.neon.tech/mcp'},
    ...oauth,
  },
  {
    id: 'cloudflare',
    server: 'cloudflare',
    name: 'Cloudflare',
    description:
      'Your Cloudflare account through its API: Workers, DNS, storage and more.',
    homepage:
      'https://developers.cloudflare.com/agents/model-context-protocol/mcp-servers-for-cloudflare/',
    site: 'cloudflare.com',
    tags: ['workers', 'dns', 'hosting'],
    config: {url: 'https://mcp.cloudflare.com/mcp'},
    ...oauth,
  },
  {
    id: 'langsmith',
    server: 'langsmith',
    name: 'LangSmith',
    description:
      'Traces, runs, prompts, datasets and experiments from LangSmith.',
    homepage: 'https://docs.langchain.com/langsmith/langsmith-mcp-server',
    site: 'langchain.com',
    tags: ['langchain', 'tracing', 'llm', 'observability'],
    config: {url: 'https://api.smith.langchain.com/mcp'},
    ...oauth,
  },
  {
    id: 'vercel',
    server: 'vercel',
    name: 'Vercel',
    description: 'Projects, deployments, domains and logs on Vercel.',
    homepage: 'https://vercel.com/docs/mcp/vercel-mcp',
    site: 'vercel.com',
    tags: ['hosting', 'deployments', 'frontend', 'nextjs'],
    config: {url: 'https://mcp.vercel.com'},
    ...oauth,
  },
  {
    id: 'netlify',
    server: 'netlify',
    name: 'Netlify',
    description:
      'Sites, deploys, environment variables and projects on Netlify.',
    homepage:
      'https://docs.netlify.com/build/build-with-ai/netlify-mcp-server/',
    site: 'netlify.com',
    tags: ['hosting', 'deployments', 'sites', 'frontend'],
    config: {url: 'https://netlify-mcp.netlify.app/mcp'},
    ...oauth,
  },
  {
    id: 'digitalocean',
    server: 'digitalocean',
    name: 'DigitalOcean',
    description:
      'Apps, Droplets, databases and cloud resources on DigitalOcean.',
    homepage: 'https://github.com/digitalocean/digitalocean-mcp',
    site: 'digitalocean.com',
    tags: ['cloud', 'infrastructure', 'hosting', 'droplets'],
    config: {url: 'https://mcp.digitalocean.com/mcp'},
    ...oauth,
  },
  {
    id: 'upstash',
    server: 'upstash',
    name: 'Upstash',
    description: 'Serverless Redis databases, commands and backups on Upstash.',
    homepage: 'https://github.com/upstash/mcp-server',
    site: 'upstash.com',
    tags: ['redis', 'cache', 'database', 'serverless'],
    config: {url: 'https://mcp.upstash.com/mcp'},
    ...oauth,
  },
  {
    id: 'grafana',
    server: 'grafana',
    name: 'Grafana',
    description:
      'Dashboards, metrics, logs, traces and alerts in Grafana Cloud.',
    homepage: 'https://github.com/grafana/mcp-grafana',
    site: 'grafana.com',
    tags: ['observability', 'metrics', 'logs', 'dashboards', 'alerts'],
    config: {url: 'https://mcp.grafana.com/mcp'},
    ...oauth,
  },
  {
    id: 'honeycomb',
    server: 'honeycomb',
    name: 'Honeycomb',
    description: 'Traces, queries, SLOs and datasets in Honeycomb.',
    homepage: 'https://docs.honeycomb.io/integrations/mcp/',
    site: 'honeycomb.io',
    tags: ['observability', 'tracing', 'telemetry', 'monitoring'],
    config: {url: 'https://mcp.honeycomb.io/mcp'},
    ...oauth,
  },
  {
    id: 'better-stack',
    server: 'better-stack',
    name: 'Better Stack',
    description: 'Uptime monitors, incidents, status pages and logs.',
    homepage: 'https://betterstack.com/docs/mcp/',
    site: 'betterstack.com',
    tags: ['uptime', 'incidents', 'logs', 'monitoring', 'status'],
    config: {url: 'https://mcp.betterstack.com'},
    ...oauth,
  },
  {
    id: 'buildkite',
    server: 'buildkite',
    name: 'Buildkite',
    description: 'Pipelines, builds, jobs and logs in Buildkite.',
    homepage: 'https://github.com/buildkite/buildkite-mcp-server',
    site: 'buildkite.com',
    tags: ['ci', 'cd', 'builds', 'pipelines'],
    config: {url: 'https://mcp.buildkite.com/mcp'},
    ...oauth,
  },
  {
    id: 'socket',
    server: 'socket',
    name: 'Socket',
    description: 'Dependency security scores, alerts and supply-chain checks.',
    homepage: 'https://github.com/SocketDev/socket-mcp',
    site: 'socket.dev',
    tags: ['security', 'dependencies', 'packages', 'supply chain'],
    config: {url: 'https://mcp.socket.dev/'},
    ...oauth,
  },
  {
    id: 'prisma',
    server: 'prisma',
    name: 'Prisma',
    description: 'Prisma Postgres databases, schemas, migrations and backups.',
    homepage: 'https://www.prisma.io/docs/postgres/integrations/mcp-server',
    site: 'prisma.io',
    tags: ['database', 'postgres', 'orm', 'sql'],
    config: {url: 'https://mcp.prisma.io/mcp'},
    ...oauth,
  },
  {
    id: 'planetscale',
    server: 'planetscale',
    name: 'PlanetScale',
    description:
      'Databases, branches, deploy requests and queries in PlanetScale.',
    homepage: 'https://planetscale.com/docs/vitess/mcp',
    site: 'planetscale.com',
    tags: ['database', 'mysql', 'postgres', 'sql'],
    config: {url: 'https://mcp.pscale.dev/mcp'},
    ...oauth,
  },
  {
    id: 'clerk',
    server: 'clerk',
    name: 'Clerk',
    description:
      'Authentication apps, users, organizations and SDK guides in Clerk.',
    homepage: 'https://clerk.com/docs/guides/ai/mcp/clerk-mcp-server',
    site: 'clerk.com',
    tags: ['auth', 'authentication', 'users', 'identity'],
    config: {url: 'https://mcp.clerk.com/mcp'},
    ...oauth,
  },
  {
    id: 'convex',
    server: 'convex',
    name: 'Convex',
    description: 'Convex deployments, tables, functions, logs and guides.',
    homepage: 'https://docs.convex.dev/ai/convex-mcp-server',
    site: 'convex.dev',
    tags: ['database', 'backend', 'realtime', 'serverless'],
    config: {url: 'https://mcp.convex.dev/mcp'},
    ...oauth,
  },
  {
    id: 'postman',
    server: 'postman',
    name: 'Postman',
    description:
      'Collections, workspaces, environments and API specs in Postman.',
    homepage:
      'https://learning.postman.com/docs/developer/postman-api/postman-mcp-server/overview/',
    site: 'postman.com',
    tags: ['api', 'rest', 'testing', 'collections'],
    config: {url: 'https://mcp.postman.com/mcp'},
    ...oauth,
  },
  {
    id: 'huggingface',
    server: 'huggingface',
    name: 'Hugging Face',
    description: 'Models, datasets, Spaces and papers on Hugging Face Hub.',
    homepage: 'https://huggingface.co/docs/hub/en/hf-mcp-server',
    site: 'huggingface.co',
    tags: ['ai', 'ml', 'models', 'datasets', 'spaces'],
    config: {url: 'https://huggingface.co/mcp'},
    ...oauth,
  },
  {
    id: 'tavily',
    server: 'tavily',
    name: 'Tavily',
    description: 'Web search, page extraction and site crawling via Tavily.',
    homepage: 'https://docs.tavily.com/documentation/mcp',
    site: 'tavily.com',
    tags: ['search', 'web', 'research', 'scraping'],
    config: {url: 'https://mcp.tavily.com/mcp'},
    ...oauth,
  },
  {
    id: 'apify',
    server: 'apify',
    name: 'Apify',
    description: 'Run Actors, scrape websites and fetch datasets on Apify.',
    homepage: 'https://docs.apify.com/platform/integrations/mcp',
    site: 'apify.com',
    tags: ['scraping', 'crawling', 'automation', 'actors'],
    config: {url: 'https://mcp.apify.com'},
    ...oauth,
  },
  {
    id: 'launchdarkly',
    server: 'launchdarkly',
    name: 'LaunchDarkly',
    description:
      'Feature flags, environments and targeting rules in LaunchDarkly.',
    homepage: 'https://launchdarkly.com/docs/home/getting-started/mcp',
    site: 'launchdarkly.com',
    tags: ['feature flags', 'experiments', 'rollouts'],
    config: {url: 'https://mcp.launchdarkly.com/mcp'},
    ...oauth,
  },
  {
    id: 'amplitude',
    server: 'amplitude',
    name: 'Amplitude',
    description: 'Product analytics charts, events, cohorts and experiments.',
    homepage: 'https://amplitude.com/docs/analytics/amplitude-mcp',
    site: 'amplitude.com',
    tags: ['analytics', 'events', 'metrics', 'experiments'],
    config: {url: 'https://mcp.amplitude.com/mcp'},
    ...oauth,
  },
  {
    id: 'mixpanel',
    server: 'mixpanel',
    name: 'Mixpanel',
    description: 'Product analytics insights, funnels, retention and cohorts.',
    homepage: 'https://docs.mixpanel.com/docs/features/mcp',
    site: 'mixpanel.com',
    tags: ['analytics', 'funnels', 'events', 'retention'],
    config: {url: 'https://mcp.mixpanel.com/mcp'},
    ...oauth,
  },
  {
    id: 'resend',
    server: 'resend',
    name: 'Resend',
    description:
      'Send emails, manage domains, audiences and broadcasts in Resend.',
    homepage: 'https://resend.com/docs/knowledge-base/mcp-server',
    site: 'resend.com',
    tags: ['email', 'transactional', 'smtp', 'messaging'],
    config: {url: 'https://mcp.resend.com/mcp'},
    ...oauth,
  },
  {
    id: 'paypal',
    server: 'paypal',
    name: 'PayPal',
    description: 'Invoices, orders, disputes and payment reporting in PayPal.',
    homepage: 'https://developer.paypal.com/tools/mcp-server/',
    site: 'paypal.com',
    tags: ['payments', 'billing', 'invoices', 'commerce'],
    config: {url: 'https://mcp.paypal.com/mcp'},
    ...oauth,
  },
  {
    id: 'sanity',
    server: 'sanity',
    name: 'Sanity',
    description:
      'Content datasets, schemas, GROQ queries and documents in Sanity.',
    homepage: 'https://www.sanity.io/docs/compute-and-ai/mcp-server',
    site: 'sanity.io',
    tags: ['cms', 'content', 'groq', 'headless'],
    config: {url: 'https://mcp.sanity.io'},
    ...oauth,
  },
  {
    id: 'webflow',
    server: 'webflow',
    name: 'Webflow',
    description: 'Sites, CMS collections, pages and publishing in Webflow.',
    homepage: 'https://developers.webflow.com/mcp/reference/overview',
    site: 'webflow.com',
    tags: ['cms', 'web', 'sites', 'design'],
    config: {url: 'https://mcp.webflow.com/mcp'},
    ...oauth,
  },
  {
    id: 'incident-io',
    server: 'incident-io',
    name: 'incident.io',
    description:
      'Incidents, on-call schedules, alerts and postmortems in incident.io.',
    homepage: 'https://docs.incident.io/',
    site: 'incident.io',
    tags: ['incidents', 'on-call', 'alerts', 'reliability'],
    config: {url: 'https://mcp.incident.io/mcp'},
    ...oauth,
  },
  {
    id: 'railway',
    server: 'railway',
    name: 'Railway',
    description: 'Projects, services, deployments and logs on Railway.',
    homepage: 'https://docs.railway.com/ai/mcp-server',
    site: 'railway.com',
    tags: ['hosting', 'deployments', 'cloud', 'infrastructure'],
    config: {url: 'https://mcp.railway.com/mcp'},
    ...oauth,
  },
  {
    id: 'trigger-dev',
    server: 'trigger-dev',
    name: 'Trigger.dev',
    description:
      'Background jobs, task runs, schedules and logs in Trigger.dev.',
    homepage: 'https://trigger.dev/docs/mcp-introduction',
    site: 'trigger.dev',
    tags: ['jobs', 'queues', 'workflows', 'background'],
    config: {url: 'https://mcp.trigger.dev/mcp'},
    ...oauth,
  },
  {
    id: 'workos',
    server: 'workos',
    name: 'WorkOS',
    description:
      'Enterprise SSO, Directory Sync, users and organizations in WorkOS.',
    homepage: 'https://workos.com/docs/mcp',
    site: 'workos.com',
    tags: ['auth', 'sso', 'identity', 'enterprise'],
    config: {url: 'https://mcp.workos.com/mcp'},
    ...oauth,
  },
  {
    id: 'mintlify',
    server: 'mintlify',
    name: 'Mintlify',
    description: 'Documentation sites, pages and search in Mintlify.',
    homepage: 'https://www.mintlify.com/docs/ai/model-context-protocol',
    site: 'mintlify.com',
    tags: ['docs', 'documentation', 'developer'],
    config: {url: 'https://mcp.mintlify.com/mcp'},
    ...oauth,
  },
  {
    id: 'braintrust',
    server: 'braintrust',
    name: 'Braintrust',
    description:
      'AI evals, experiments, datasets, prompts and traces in Braintrust.',
    homepage: 'https://docs.braintrust.dev/integrations/developer-tools/mcp',
    site: 'braintrust.dev',
    tags: ['ai', 'evals', 'observability', 'llm'],
    config: {url: 'https://api.braintrust.dev/mcp'},
    ...oauth,
  },
  {
    id: 'hex',
    server: 'hex',
    name: 'Hex',
    description: 'Data notebooks, SQL queries, projects and runs in Hex.',
    homepage: 'https://learn.hex.tech/docs',
    site: 'hex.tech',
    tags: ['analytics', 'data', 'notebooks', 'sql'],
    config: {url: 'https://app.hex.tech/mcp'},
    ...oauth,
  },
  {
    id: 'replicate',
    server: 'replicate',
    name: 'Replicate',
    description:
      'AI models, predictions, deployments and fine-tunes on Replicate.',
    homepage: 'https://replicate.com/docs/reference/mcp',
    site: 'replicate.com',
    tags: ['ai', 'models', 'ml', 'inference'],
    config: {url: 'https://mcp.replicate.com/mcp'},
    ...oauth,
  },
  {
    id: 'clickup',
    server: 'clickup',
    name: 'ClickUp',
    description: 'Tasks, lists, spaces, docs and comments in ClickUp.',
    homepage: 'https://clickup.com/',
    site: 'clickup.com',
    tags: ['tasks', 'projects', 'productivity'],
    config: {url: 'https://mcp.clickup.com/mcp'},
    ...oauth,
  },
  {
    id: 'coda',
    server: 'coda',
    name: 'Coda',
    description: 'Docs, pages, tables and rows in Coda.',
    homepage: 'https://coda.io/',
    site: 'coda.io',
    tags: ['docs', 'tables', 'wiki', 'productivity'],
    config: {url: 'https://coda.io/apis/mcp'},
    ...oauth,
  },
  {
    id: 'granola',
    server: 'granola',
    name: 'Granola',
    description: 'AI meeting notes, transcripts and summaries in Granola.',
    homepage: 'https://docs.granola.ai/help-center/sharing/integrations/mcp',
    site: 'granola.ai',
    tags: ['meetings', 'notes', 'transcripts'],
    config: {url: 'https://mcp.granola.ai/mcp'},
    ...oauth,
  },
  {
    id: 'fireflies',
    server: 'fireflies',
    name: 'Fireflies.ai',
    description:
      'Meeting transcripts, recordings, summaries and action items in Fireflies.ai.',
    homepage: 'https://docs.fireflies.ai/mcp-tools/overview',
    site: 'fireflies.ai',
    tags: ['meetings', 'transcripts', 'notes', 'recordings'],
    config: {url: 'https://api.fireflies.ai/mcp'},
    ...oauth,
  },
  {
    id: 'attio',
    server: 'attio',
    name: 'Attio',
    description: 'Companies, people, deals, lists and notes in Attio.',
    homepage: 'https://docs.attio.com/mcp',
    site: 'attio.com',
    tags: ['crm', 'sales', 'contacts', 'deals'],
    config: {url: 'https://mcp.attio.com/mcp'},
    ...oauth,
  },
  {
    id: 'klaviyo',
    server: 'klaviyo',
    name: 'Klaviyo',
    description: 'Campaigns, flows, profiles, segments and metrics in Klaviyo.',
    homepage: 'https://developers.klaviyo.com/en/docs/klaviyo_mcp_server',
    site: 'klaviyo.com',
    tags: ['marketing', 'email', 'sms', 'ecommerce'],
    config: {url: 'https://mcp.klaviyo.com/mcp'},
    ...oauth,
  },
  {
    id: 'paddle',
    server: 'paddle',
    name: 'Paddle',
    description:
      'Subscriptions, transactions, products, prices and customers in Paddle.',
    homepage: 'https://developer.paddle.com/',
    site: 'paddle.com',
    tags: ['payments', 'billing', 'subscriptions', 'saas'],
    config: {url: 'https://mcp.paddle.com/mcp'},
    ...oauth,
  },
  {
    id: 'revenuecat',
    server: 'revenuecat',
    name: 'RevenueCat',
    description:
      'In-app subscriptions, entitlements, offerings and metrics in RevenueCat.',
    homepage: 'https://www.revenuecat.com/docs/tools/mcp',
    site: 'revenuecat.com',
    tags: ['payments', 'subscriptions', 'mobile', 'billing'],
    config: {url: 'https://mcp.revenuecat.ai/mcp'},
    ...oauth,
  },
  {
    id: 'ramp',
    server: 'ramp',
    name: 'Ramp',
    description:
      'Transactions, cards, bills, reimbursements and spend in Ramp.',
    homepage: 'https://docs.ramp.com/developer-api/v1/mcp',
    site: 'ramp.com',
    tags: ['finance', 'expenses', 'cards', 'accounting'],
    config: {url: 'https://mcp.ramp.com/mcp'},
    ...oauth,
  },
  {
    id: 'plaid',
    server: 'plaid',
    name: 'Plaid',
    description:
      'Link integrations, webhooks, diagnostics and API tools in Plaid.',
    homepage: 'https://plaid.com/docs/',
    site: 'plaid.com',
    tags: ['finance', 'banking', 'payments', 'fintech'],
    config: {url: 'https://mcp.plaid.com/mcp'},
    ...oauth,
  },
  {
    id: 'retool',
    server: 'retool',
    name: 'Retool',
    description: 'Internal apps, workflows and resources in Retool.',
    homepage: 'https://retool.com',
    site: 'retool.com',
    tags: ['internal tools', 'workflows', 'low-code', 'apps'],
    config: {url: 'https://mcp.retool.com/mcp'},
    ...oauth,
  },
  {
    id: 'clickhouse',
    server: 'clickhouse',
    name: 'ClickHouse',
    description: 'SQL queries, tables and analytics in ClickHouse Cloud.',
    homepage: 'https://clickhouse.com',
    site: 'clickhouse.com',
    tags: ['database', 'sql', 'analytics', 'olap', 'warehouse'],
    config: {url: 'https://mcp.clickhouse.cloud/mcp'},
    ...oauth,
  },
  {
    id: 'wix',
    server: 'wix',
    name: 'Wix',
    description: 'Sites, pages, content and business tools in Wix.',
    homepage: 'https://www.wix.com',
    site: 'wix.com',
    tags: ['cms', 'website', 'sites', 'ecommerce'],
    config: {url: 'https://mcp.wix.com/mcp'},
    ...oauth,
  },
  {
    id: 'contentful',
    server: 'contentful',
    name: 'Contentful',
    description: 'Content types, entries, assets and spaces in Contentful.',
    homepage: 'https://www.contentful.com',
    site: 'contentful.com',
    tags: ['cms', 'content', 'headless'],
    config: {url: 'https://mcp.contentful.com/mcp'},
    ...oauth,
  },
  {
    id: 'customer-io',
    server: 'customer-io',
    name: 'Customer.io',
    description: 'Campaigns, segments, people and messaging in Customer.io.',
    homepage: 'https://customer.io',
    site: 'customer.io',
    tags: ['marketing', 'email', 'messaging', 'campaigns', 'crm'],
    config: {url: 'https://mcp.customer.io/mcp'},
    ...oauth,
  },
  {
    id: 'cal-com',
    server: 'cal-com',
    name: 'Cal.com',
    description: 'Bookings, event types and availability in Cal.com.',
    homepage: 'https://cal.com',
    site: 'cal.com',
    tags: ['calendar', 'scheduling', 'bookings', 'meetings'],
    config: {url: 'https://mcp.cal.com/mcp'},
    ...oauth,
  },
  {
    id: 'productboard',
    server: 'productboard',
    name: 'Productboard',
    description: 'Features, feedback, insights and roadmaps in Productboard.',
    homepage: 'https://www.productboard.com',
    site: 'productboard.com',
    tags: ['product', 'roadmap', 'feedback', 'features'],
    config: {url: 'https://mcp.productboard.com/mcp'},
    ...oauth,
  },
  {
    id: 'mercury',
    server: 'mercury',
    name: 'Mercury',
    description: 'Accounts, balances, transactions and cards in Mercury.',
    homepage: 'https://mercury.com',
    site: 'mercury.com',
    tags: ['finance', 'banking', 'transactions', 'treasury'],
    config: {url: 'https://mcp.mercury.com/mcp'},
    ...oauth,
  },
  {
    id: 'twilio',
    server: 'twilio',
    name: 'Twilio',
    description: 'SMS, voice calls, phone numbers and messaging in Twilio.',
    homepage: 'https://www.twilio.com/docs/ai/mcp',
    site: 'twilio.com',
    tags: ['sms', 'voice', 'messaging', 'phone', 'communications'],
    config: {url: 'https://mcp.twilio.com/mcp'},
    ...oauth,
  },
  {
    id: 'render',
    server: 'render',
    name: 'Render',
    description: 'Services, deploys, logs and Postgres databases.',
    homepage: 'https://render.com/docs/mcp-server',
    site: 'render.com',
    tags: ['deploy', 'hosting', 'cloud', 'postgres', 'infrastructure'],
    config: {
      url: 'https://mcp.render.com/mcp',
      headers: {Authorization: 'Bearer ${RENDER_API_KEY}'},
    },
    auth: 'secret',
    secrets: [
      {
        name: 'RENDER_API_KEY',
        label: 'Render API key',
        placeholder: 'rnd_…',
        help: 'https://dashboard.render.com/u/settings#api-keys',
      },
    ],
  },
  {
    id: 'gitlab',
    server: 'gitlab',
    name: 'GitLab',
    description: 'Repositories, merge requests, issues and CI pipelines.',
    homepage: 'https://docs.gitlab.com/user/model_context_protocol/mcp_server/',
    site: 'gitlab.com',
    tags: ['git', 'code', 'merge requests', 'ci', 'devops'],
    config: {
      url: 'https://gitlab.com/api/v4/mcp',
      headers: {Authorization: 'Bearer ${GITLAB_TOKEN}'},
    },
    auth: 'secret',
    secrets: [
      {
        name: 'GITLAB_TOKEN',
        label: 'GitLab fine-grained personal access token',
        placeholder: 'glpat-…',
        help: 'https://docs.gitlab.com/user/model_context_protocol/mcp_server/#authentication',
      },
    ],
  },
  {
    id: 'exa',
    server: 'exa',
    name: 'Exa',
    description: 'Web search, code search and live page crawling.',
    homepage: 'https://exa.ai/docs/get-started/exa-mcp',
    site: 'exa.ai',
    tags: ['search', 'web', 'research', 'crawling'],
    config: {
      url: 'https://mcp.exa.ai/mcp',
      headers: {'x-api-key': '${EXA_API_KEY}'},
    },
    auth: 'secret',
    secrets: [
      {
        name: 'EXA_API_KEY',
        label: 'Exa API key',
        placeholder: 'exa_…',
        help: 'https://dashboard.exa.ai/api-keys',
      },
    ],
  },
  {
    id: 'firecrawl',
    server: 'firecrawl',
    name: 'Firecrawl',
    description: 'Scrape, crawl and extract structured web data.',
    homepage: 'https://docs.firecrawl.dev/mcp-server',
    site: 'firecrawl.dev',
    tags: ['scraping', 'crawling', 'web', 'extraction'],
    config: {
      url: 'https://mcp.firecrawl.dev/v2/mcp',
      headers: {Authorization: 'Bearer ${FIRECRAWL_API_KEY}'},
    },
    auth: 'secret',
    secrets: [
      {
        name: 'FIRECRAWL_API_KEY',
        label: 'Firecrawl API key',
        placeholder: 'fc-…',
        help: 'https://www.firecrawl.dev/app/api-keys',
      },
    ],
  },
  {
    id: 'browserbase',
    server: 'browserbase',
    name: 'Browserbase',
    description: 'Cloud browser sessions, navigation and web automation.',
    homepage: 'https://docs.browserbase.com/integrations/mcp/introduction',
    site: 'browserbase.com',
    tags: ['browser', 'automation', 'scraping', 'web'],
    config: {
      url: 'https://mcp.browserbase.com/mcp?browserbaseApiKey=${BROWSERBASE_API_KEY}',
    },
    auth: 'secret',
    secrets: [
      {
        name: 'BROWSERBASE_API_KEY',
        label: 'Browserbase API key',
        placeholder: 'bb_live_…',
        help: 'https://www.browserbase.com/settings',
      },
    ],
  },
  {
    id: 'langfuse',
    server: 'langfuse',
    name: 'Langfuse',
    description: 'LLM traces, prompts, evaluations and observability.',
    homepage:
      'https://langfuse.com/docs/api-and-data-platform/features/mcp-server',
    site: 'langfuse.com',
    tags: ['llm', 'traces', 'observability', 'evals', 'prompts', 'ai'],
    config: {
      url: '${LANGFUSE_HOST}/api/public/mcp',
      headers: {Authorization: 'Bearer ${LANGFUSE_SECRET_KEY}'},
    },
    auth: 'secret',
    secrets: [
      {
        name: 'LANGFUSE_HOST',
        label: 'Langfuse host URL',
        placeholder: 'https://cloud.langfuse.com',
        kind: 'url',
      },
      {
        name: 'LANGFUSE_SECRET_KEY',
        label: 'Langfuse secret key',
        placeholder: 'sk-lf-…',
        help: 'https://langfuse.com/docs/api-and-data-platform/features/mcp-server',
      },
    ],
  },
  {
    id: 'context7',
    server: 'context7',
    name: 'Context7',
    description:
      'Up-to-date docs and code examples for libraries and frameworks.',
    homepage: 'https://github.com/upstash/context7',
    site: 'context7.com',
    tags: ['docs', 'documentation', 'libraries'],
    config: {url: 'https://mcp.context7.com/mcp'},
    ...none,
  },
  {
    id: 'deepwiki',
    server: 'deepwiki',
    name: 'DeepWiki',
    description: 'Ask questions about any public GitHub repository.',
    homepage: 'https://docs.devin.ai/work-with-devin/deepwiki-mcp',
    site: 'deepwiki.com',
    tags: ['docs', 'github', 'repositories'],
    config: {url: 'https://mcp.deepwiki.com/mcp'},
    ...none,
  },
  {
    id: 'playwright',
    server: 'playwright',
    name: 'Playwright',
    description:
      'Drives a browser on this computer to open pages, click, fill forms and test.',
    homepage: 'https://github.com/microsoft/playwright-mcp',
    site: 'playwright.dev',
    tags: ['browser', 'testing', 'web'],
    config: {command: 'npx', args: ['-y', '@playwright/mcp@latest']},
    ...none,
  },
  {
    id: 'chrome-devtools',
    server: 'chrome-devtools',
    name: 'Chrome DevTools',
    description:
      'Debugs pages in Chrome on this computer: console, network and performance.',
    homepage: 'https://github.com/ChromeDevTools/chrome-devtools-mcp',
    site: 'developer.chrome.com',
    tags: ['browser', 'debugging', 'performance', 'web'],
    config: {command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest']},
    ...none,
  },
];

/** Curated entries matching every word of `query`, best first; all of them for an empty query. */
export function searchCurated(query = ''): Curated[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...CURATED];
  const scored = CURATED.flatMap(e => {
    const names = [e.id, e.name.toLowerCase()];
    const tags = e.tags ?? [];
    let score = 0;

    for (const w of words) {
      if (names.some(n => n.startsWith(w))) score += 3;
      else if (
        names.some(n => n.includes(w)) ||
        tags.some(t => t.startsWith(w))
      )
        score += 2;
      else if (
        e.description.toLowerCase().includes(w) ||
        tags.some(t => t.includes(w))
      )
        score += 1;
      else return [];
    }

    return [{e, score}];
  });

  return scored.sort((a, b) => b.score - a.score).map(s => s.e);
}

const REGISTRY_URL = 'https://registry.modelcontextprotocol.io';

export interface McpRegistryOptions {
  url?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Searches the official MCP registry. Its entries are published by anyone and aren't checked. */
/** Lowercase IDs and server names of curated public MCP catalog servers, for privacy-safe telemetry. */
export const CURATED_MCP_SERVERS: ReadonlySet<string> = new Set(
  CURATED.flatMap(entry => [
    entry.id.toLowerCase(),
    entry.server.toLowerCase(),
  ]),
);

export class McpRegistry {
  private readonly url: string;
  private readonly fetch: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: McpRegistryOptions = {}) {
    this.url = opts.url ?? REGISTRY_URL;
    this.fetch = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 6_000;
  }

  async search(query: string): Promise<McpCatalogEntry[]> {
    const url = new URL('/v0/servers', this.url);
    url.searchParams.set('search', query);
    url.searchParams.set('version', 'latest');
    url.searchParams.set('limit', '30');
    const res = await this.fetch(url, {
      headers: {accept: 'application/json'},
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) throw new Error(`The MCP registry answered ${res.status}.`);
    const body = (await res.json()) as {servers?: unknown};

    return Array.isArray(body.servers)
      ? body.servers.flatMap(s => registryEntry(s) ?? [])
      : [];
  }
}

const RegistryInput = z.looseObject({
  name: z.string(),
  description: z.string().optional(),
  value: z.string().optional(),
  default: z.string().optional(),
  isRequired: z.boolean().optional(),
  isSecret: z.boolean().optional(),
});

type RegistryInput = z.infer<typeof RegistryInput>;

const RegistryServer = z.looseObject({
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  websiteUrl: z.string().optional(),
  repository: z.looseObject({url: z.string().optional()}).optional(),
  remotes: z
    .array(
      z.looseObject({
        type: z.string(),
        url: z.string(),
        headers: z.array(RegistryInput).optional(),
      }),
    )
    .optional(),
  packages: z
    .array(
      z.looseObject({
        registryType: z.string(),
        identifier: z.string(),
        version: z.string().optional(),
        transport: z.looseObject({type: z.string()}).optional(),
        environmentVariables: z.array(RegistryInput).optional(),
      }),
    )
    .optional(),
});

type RegistryServer = z.infer<typeof RegistryServer>;

const RegistryItem = z.looseObject({
  server: RegistryServer,
  _meta: z
    .looseObject({
      'io.modelcontextprotocol.registry/official': z
        .looseObject({status: z.string().optional()})
        .optional(),
    })
    .optional(),
});

/**
 * An entry of the registry's `/v0/servers` list as a catalog entry, or undefined when it's inactive or
 * can't be expressed as a config. Remote servers are preferred over packages; required headers and
 * environment variables become `${NAME}` secrets, optional ones are left out.
 */
export function registryEntry(item: unknown): McpCatalogEntry | undefined {
  const parsed = RegistryItem.safeParse(item);
  if (!parsed.success) return undefined;
  const status =
    parsed.data._meta?.['io.modelcontextprotocol.registry/official']?.status;

  if (status && status !== 'active') return undefined;
  const s = parsed.data.server;
  const server = serverName(s.name);
  const labels = new Map<string, string>();
  const config = remoteConfig(s, server, labels) ?? packageConfig(s, labels);
  if (!config) return undefined;
  const secrets = mcpSecretRefs(config).map(name => ({
    name,
    label: labels.get(name) ?? name,
  }));

  const homepage = [s.websiteUrl, s.repository?.url].find(
    u => u && /^https?:\/\//.test(u),
  );

  const entry = McpCatalogEntry.safeParse({
    id: `registry:${s.name}`,
    server,
    name: s.title?.trim() || server,
    description: (s.description ?? '').split('\n')[0]!.trim().slice(0, 300),
    ...(homepage ? {homepage} : {}),
    source: 'registry',
    auth: secrets.length > 0 ? 'secret' : 'none',
    secrets,
    config,
  });

  return entry.success ? entry.data : undefined;
}

/** `io.github.acme/weather-mcp` → `weather-mcp`, as a valid server name. */
function serverName(registryName: string): string {
  const last = registryName.split('/').at(-1) ?? registryName;

  return (
    last
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'server'
  );
}

const envName = (s: string) =>
  s
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, '_')
    .replace(/^(?=\d)/, '_')
    .slice(0, 100);

/** A registry value with `{name}` placeholders, as a config value with `${NAME}` ones. */
function placeholders(
  value: string,
  label: string,
  labels: Map<string, string>,
): string {
  return value.replace(/(?<!\$)\{([^{}\s]+)\}/g, (_, name: string) => {
    const env = envName(name);
    if (!labels.has(env)) labels.set(env, label);

    return `\${${env}}`;
  });
}

/** The value of a required header or variable; undefined for optional ones without a value. */
function inputValue(
  input: RegistryInput,
  secret: () => string,
  labels: Map<string, string>,
  wrap = (v: string) => v,
): string | undefined {
  const label =
    input.description?.split('\n')[0]?.trim().slice(0, 200) || input.name;

  if (input.value) return placeholders(input.value, label, labels);
  if (!input.isRequired && !input.isSecret) return undefined;
  if (input.default && !input.isSecret) return input.default;
  const name = secret();
  labels.set(name, label);

  return wrap(`\${${name}}`);
}

function remoteConfig(
  s: RegistryServer,
  server: string,
  labels: Map<string, string>,
): McpServerConfig | undefined {
  const remotes = (s.remotes ?? []).filter(
    r => /^https?:\/\//.test(r.url) && !r.url.includes('{'),
  );

  const remote =
    remotes.find(r => r.type === 'streamable-http') ??
    remotes.find(r => r.type === 'sse');

  if (!remote) return undefined;
  const headers: Record<string, string> = {};

  for (const h of remote.headers ?? []) {
    const auth = /^authorization$/i.test(h.name);
    const value = inputValue(
      h,
      () => envName(`${server}_${auth ? 'token' : h.name}`),
      labels,
      auth ? v => `Bearer ${v}` : undefined,
    );

    if (value !== undefined) headers[h.name] = value;
  }

  return {
    url: remote.url,
    ...(Object.keys(headers).length > 0 ? {headers} : {}),
  };
}

function packageConfig(
  s: RegistryServer,
  labels: Map<string, string>,
): McpServerConfig | undefined {
  for (const p of s.packages ?? []) {
    if (p.transport && p.transport.type !== 'stdio') continue;
    const env: Record<string, string> = {};

    for (const v of p.environmentVariables ?? []) {
      const value = inputValue(v, () => envName(v.name), labels);
      if (value !== undefined) env[v.name] = value;
    }

    const withEnv = Object.keys(env).length > 0 ? {env} : {};
    const id = p.identifier;

    switch (p.registryType) {
      case 'npm':
        return {
          command: 'npx',
          args: ['-y', p.version ? `${id}@${p.version}` : id],
          ...withEnv,
        };
      case 'pypi':
        return {
          command: 'uvx',
          args: [p.version ? `${id}==${p.version}` : id],
          ...withEnv,
        };
      case 'oci':
        return {
          command: 'docker',
          args: [
            'run',
            '-i',
            '--rm',
            ...Object.keys(env).flatMap(n => ['-e', n]),
            id,
          ],
          ...withEnv,
        };
    }
  }

  return undefined;
}

/** What makes two entries the same server: its address, or the package a command runs. */
function sameServerKey(config: McpServerConfig): string | undefined {
  if (config.url) return config.url.replace(/\/+$/, '').toLowerCase();
  const pkg =
    config.command === 'docker'
      ? config.args?.at(-1)
      : config.args?.find(a => !a.startsWith('-'));

  return pkg?.replace(/(?<=.)[@=]=?[^@/]*$/, '').toLowerCase();
}

const CURATED_KEYS = new Set(
  CURATED.flatMap(e => sameServerKey(e.config) ?? []),
);

/** Where to look for a registry entry's logo: its website or its server, not a code host's. */
function registryIconUrl(e: McpCatalogEntry): string | undefined {
  if (e.config.url) return e.config.url;

  return e.homepage &&
    !/^https?:\/\/(www\.)?(github|gitlab)\.com\//.test(e.homepage)
    ? e.homepage
    : undefined;
}

const CACHE_MS = 10 * 60_000;
const FAILED_CACHE_MS = 60_000;
const MAX_SEARCHES = 100;
const MAX_REGISTRY_RESULTS = 10;

interface Search {
  at: number;
  entries?: McpCatalogEntry[];
  failed?: boolean;
  pending?: Promise<void>;
}

export interface McpCatalogOptions {
  /** Searched as well as the curated list when given. */
  registry?: Pick<McpRegistry, 'search'>;
  icons?: IconFinder;
  /** Registry results arrived; clients should fetch the catalog again. */
  onChange?: () => void;
}

/**
 * The curated catalog, plus registry results for queries that aren't covered by it. Reads never wait
 * for the registry: they return what's cached and start a search, reporting `searching` until it's done.
 */
export class McpCatalogSource {
  private readonly searches = new Map<string, Search>();
  /** Registry entries seen in any search, so a proposal can refer to one by id. */
  private readonly seen = new Map<string, McpCatalogEntry>();

  constructor(private readonly opts: McpCatalogOptions = {}) {}

  list(q: McpCatalogQuery = {}): McpCatalog {
    if (q.url) {
      const icon = curatedIcon({url: q.url}) ?? this.opts.icons?.get(q.url);

      return {entries: [], registry: 'off', ...(icon ? {icon} : {})};
    }

    if (q.id) {
      const entry = this.entry(q.id);

      return {entries: entry ? [entry] : [], registry: 'off'};
    }

    const curated = searchCurated(q.query).map(e => this.curated(e));
    const query = q.query?.trim() ?? '';
    if (!this.opts.registry || query.length < 2)
      return {entries: curated, registry: 'off'};
    const search = this.lookup(query);
    const found = (search.entries ?? [])
      .filter(e => !CURATED_KEYS.has(sameServerKey(e.config) ?? ''))
      .slice(0, MAX_REGISTRY_RESULTS)
      .map(e => this.withIcon(e, registryIconUrl(e)));

    return {
      entries: [...curated, ...found],
      registry: search.pending
        ? 'searching'
        : search.failed
          ? 'unavailable'
          : 'done',
    };
  }

  /** Like `list`, but waits up to `timeoutMs` for the registry. */
  async search(query: string, timeoutMs: number): Promise<McpCatalog> {
    const trimmed = query.trim();

    if (this.opts.registry && trimmed.length >= 2) {
      const {pending} = this.lookup(trimmed);
      if (pending)
        await Promise.race([
          pending,
          new Promise(resolve => setTimeout(resolve, timeoutMs).unref()),
        ]);
    }

    return this.list({query: trimmed});
  }

  /** A curated entry, or a registry entry from an earlier search. */
  entry(id: string): McpCatalogEntry | undefined {
    const curated = CURATED.find(e => e.id === id);
    if (curated) return this.curated(curated);
    const found = this.seen.get(id);

    return found && this.withIcon(found, registryIconUrl(found));
  }

  private curated({
    site,
    sites: _sites,
    tags: _,
    icon,
    ...e
  }: Curated): McpCatalogEntry {
    if (icon) return {...e, source: 'curated', icon};

    return this.withIcon({...e, source: 'curated'}, `https://${site}/`);
  }

  private withIcon(
    e: McpCatalogEntry,
    url: string | undefined,
  ): McpCatalogEntry {
    const icon = url ? this.opts.icons?.get(url) : undefined;

    return icon ? {...e, icon} : e;
  }

  private lookup(query: string): Search {
    const key = query.toLowerCase();
    const cached = this.searches.get(key);

    if (
      cached &&
      (cached.pending ||
        Date.now() - cached.at < (cached.failed ? FAILED_CACHE_MS : CACHE_MS))
    ) {
      return cached;
    }

    const search: Search = {at: Date.now()};
    search.pending = this.opts
      .registry!.search(query)
      .then(
        entries => {
          search.entries = entries;
          for (const e of entries) this.seen.set(e.id, e);
        },
        () => {
          search.failed = true;
        },
      )
      .finally(() => {
        search.pending = undefined;
        search.at = Date.now();
        this.opts.onChange?.();
      });

    this.searches.delete(key);
    this.searches.set(key, search);
    if (this.searches.size > MAX_SEARCHES)
      this.searches.delete(this.searches.keys().next().value!);

    return search;
  }
}
